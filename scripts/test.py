#!/usr/bin/env python3
"""Run test suites with bounded parallelism, only showing output from failures."""

import base64
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parent.parent
E2E_HELPER_DIR = ROOT / "scripts" / "e2e"
if str(E2E_HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(E2E_HELPER_DIR))

from e2e_run import allocate_loopback_port

CREDENTIALS_FILE = ROOT / ".test-credentials.json"
ENV_BEFORE_DOTENV = set(os.environ)
_ACTIVE_SUITE_GROUPS: set[int] = set()
_ACTIVE_SUITE_GROUPS_LOCK = threading.Lock()

# OpenAI device auth constants (same as packages/desktop/src/core/codex-auth.ts)
CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_ISSUER = "https://auth.openai.com"
CODEX_VERIFICATION_URL = "https://auth.openai.com/codex/device"


def available_cpu_count() -> int:
    """Return the CPUs available to this process, honoring affinity when possible."""
    try:
        affinity = os.sched_getaffinity(0)
    except (AttributeError, OSError):
        affinity = None
    if affinity:
        return len(affinity)
    return max(1, os.cpu_count() or 1)


def suite_worker_count(suite_count: int, cpu_count: int | None = None) -> int:
    """Leave CPU headroom because each test suite also runs parallel workers."""
    if suite_count <= 0:
        return 0
    cores = max(1, cpu_count if cpu_count is not None else available_cpu_count())
    return min(suite_count, max(1, cores // 2))


def load_dotenv() -> None:
    """Load .env file into os.environ (without overriding existing vars)."""
    env_file = ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if key and key not in os.environ:
            os.environ[key] = value


load_dotenv()


def explicit_env_or_default(key: str, default: str) -> str:
    value = os.environ.get(key, "")
    if key in ENV_BEFORE_DOTENV and value:
        return value
    return default


def unique_e2e_port(key: str) -> str:
    configured = explicit_env_or_default(key, "")
    return configured or str(allocate_loopback_port())


def approval_e2e_port(key: str, legacy_key: str) -> str:
    configured = explicit_env_or_default(key, "")
    legacy = explicit_env_or_default(legacy_key, "")
    return configured or legacy or str(allocate_loopback_port())


HERMES_API_PORT = unique_e2e_port("THECHAT_E2E_API_PORT")
HERMES_POSTGRES_PORT = unique_e2e_port("THECHAT_E2E_POSTGRES_PORT")
HERMES_REDIS_PORT = unique_e2e_port("THECHAT_E2E_REDIS_PORT")
APPROVAL_API_PORT = approval_e2e_port(
    "THECHAT_APPROVAL_E2E_API_PORT", "THECHAT_E2E_API_PORT"
)
APPROVAL_POSTGRES_PORT = approval_e2e_port(
    "THECHAT_APPROVAL_E2E_POSTGRES_PORT", "THECHAT_E2E_POSTGRES_PORT"
)
APPROVAL_REDIS_PORT = approval_e2e_port(
    "THECHAT_APPROVAL_E2E_REDIS_PORT", "THECHAT_E2E_REDIS_PORT"
)
APPROVAL_MODEL_PORT = unique_e2e_port("HERMES_APPROVAL_E2E_MODEL_PORT")
APPROVAL_WEBHOOK_PORT = unique_e2e_port("HERMES_APPROVAL_E2E_WEBHOOK_PORT")
REQUESTS_API_PORT = unique_e2e_port("THECHAT_REQUESTS_E2E_API_PORT")
REQUESTS_POSTGRES_PORT = unique_e2e_port("THECHAT_REQUESTS_E2E_POSTGRES_PORT")
REQUESTS_REDIS_PORT = unique_e2e_port("THECHAT_REQUESTS_E2E_REDIS_PORT")
REQUESTS_MODEL_PORT = unique_e2e_port("HERMES_REQUESTS_E2E_MODEL_PORT")
REQUESTS_WEBHOOK_PORT = unique_e2e_port("HERMES_REQUESTS_E2E_WEBHOOK_PORT")

BACKEND_PORT = int(os.environ.get("THECHAT_BACKEND_PORT", 3000))


def is_backend_running() -> bool:
    """Check if there's a process listening on the backend port."""
    try:
        with socket.create_connection(("localhost", BACKEND_PORT), timeout=1):
            return True
    except OSError:
        return False


def is_postgres_running() -> bool:
    """Check if PostgreSQL is reachable using DATABASE_URL from env."""
    from urllib.parse import urlparse
    db_url = os.environ.get("DATABASE_URL", "")
    if not db_url:
        return False
    parsed = urlparse(db_url)
    host = parsed.hostname or "localhost"
    port = parsed.port or 5432
    try:
        with socket.create_connection((host, port), timeout=1):
            return True
    except OSError:
        return False


def is_redis_running() -> bool:
    """Check if Redis is reachable using REDIS_URL from env or local compose defaults."""
    from urllib.parse import urlparse
    redis_url = os.environ.get("REDIS_URL", "redis://localhost:16380")
    parsed = urlparse(redis_url)
    host = parsed.hostname or "localhost"
    port = parsed.port or 6379
    try:
        with socket.create_connection((host, port), timeout=1):
            return True
    except OSError:
        return False


def start_disposable_backend(timeout: float = 60.0) -> tuple[subprocess.Popen, int] | None:
    """Start the API (src/index.ts) on a free loopback port; None if it does not come up."""
    port = allocate_loopback_port()
    env = {
        **os.environ,
        "THECHAT_BACKEND_HOST": "127.0.0.1",
        "THECHAT_BACKEND_PORT": str(port),
        "THECHAT_BACKEND_URL": f"http://127.0.0.1:{port}",
        "THECHAT_OTEL_ENABLED": "false",
    }
    proc = subprocess.Popen(
        ["bun", "run", "--env-file", "../../.env", "src/index.ts"],
        cwd=ROOT / "packages" / "api",
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    _register_suite_group(proc.pid)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and proc.poll() is None:
        try:
            with urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as resp:
                if resp.status == 200:
                    return proc, port
        except OSError:
            time.sleep(0.25)
    stop_disposable_backend(proc)
    return None


def stop_disposable_backend(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=15)
    except ProcessLookupError:
        pass
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
    finally:
        _unregister_suite_group(proc.pid)


def rust_cmd() -> list[str]:
    """Rust unit tests only — ignored tests are handled by opt-in suites (mcp, codex)."""
    return [
        "cargo",
        "test",
        "--manifest-path",
        "packages/desktop/src-tauri/Cargo.toml",
    ]


# Default suites start in this order: longest first, so the API suite (mostly
# I/O-bound, and the longest) is never queued behind short suites.
SUITES = [
    {
        "name": "api",
        "cmd": ["pnpm", "--filter", "@thechat/api", "test"],
    },
    {
        "name": "agent-adapter",
        "cmd": ["pnpm", "--filter", "@thechat/agent-adapter", "test"],
    },
    {
        "name": "client",
        "cmd": ["pnpm", "--filter", "@thechat/client", "test:unit"],
        "vitest": True,
    },
    {
        "name": "typecheck",
        "cmd": ["pnpm", "-r", "exec", "tsc", "--noEmit"],
    },
    {
        "name": "web",
        "cmd": ["pnpm", "--filter", "@thechat/web", "test:unit"],
        "vitest": True,
    },
    {
        "name": "client-boundaries",
        "cmd": ["pnpm", "test:boundaries"],
    },
    {
        "name": "web-build",
        "cmd": ["pnpm", "test:web:build"],
    },
    {
        "name": "desktop",
        "cmd": ["pnpm", "--filter", "@thechat/desktop", "test:unit"],
        "vitest": True,
    },
    {
        "name": "rust",
        "cmd": rust_cmd(),
    },
    {
        "name": "integration",
        "cmd": ["pnpm", "--filter", "@thechat/desktop", "test:integration"],
        "env": {"INTEGRATION": "true"},
        "vitest": True,
    },
    {
        "name": "tauri-config",
        "cmd": ["python3", "scripts/test_tauri_flavors.py"],
    },
    {
        "name": "mcp",
        "cmd": [
            "cargo", "test",
            "--manifest-path", "packages/desktop/src-tauri/Cargo.toml",
            "mcp::tests", "--", "--ignored",
        ],
        "opt_in": True,  # local MCP integration tests (slow, needs npx)
    },
    {
        "name": "codex",
        "cmd": [
            "cargo", "test",
            "--manifest-path", "packages/desktop/src-tauri/Cargo.toml",
            "codex_live", "--", "--ignored", "--test-threads=1", "--nocapture",
        ],
        "opt_in": True,  # needs CODEX_ACCESS_TOKEN credentials
    },
    {
        "name": "hermes",
        "cmd": ["python3", "scripts/e2e/hermes-bot-flow.py"],
        "env": {
            "THECHAT_E2E_API_PORT": HERMES_API_PORT,
            "THECHAT_E2E_POSTGRES_PORT": HERMES_POSTGRES_PORT,
            "THECHAT_E2E_REDIS_PORT": HERMES_REDIS_PORT,
            "THECHAT_E2E_DATABASE_URL": explicit_env_or_default(
                "THECHAT_E2E_DATABASE_URL",
                f"postgres://thechat:thechat@localhost:{HERMES_POSTGRES_PORT}/thechat",
            ),
            "THECHAT_E2E_REDIS_URL": explicit_env_or_default(
                "THECHAT_E2E_REDIS_URL",
                f"redis://localhost:{HERMES_REDIS_PORT}",
            ),
            "HERMES_E2E_SOURCE_DIR": explicit_env_or_default(
                "HERMES_E2E_SOURCE_DIR",
                str(ROOT.parent / "hermes-agent"),
            ),
        },
        "opt_in": True,  # real Hermes Gateway source checkout + provider API key
    },
    {
        "name": "hermes-approval-ui",
        "cmd": ["python3", "scripts/e2e/hermes-approval-ui-flow.py"],
        "env": {
            "THECHAT_E2E_API_PORT": APPROVAL_API_PORT,
            "THECHAT_E2E_POSTGRES_PORT": APPROVAL_POSTGRES_PORT,
            "THECHAT_E2E_REDIS_PORT": APPROVAL_REDIS_PORT,
            "THECHAT_E2E_DATABASE_URL": explicit_env_or_default(
                "THECHAT_E2E_DATABASE_URL",
                f"postgres://thechat:thechat@localhost:{APPROVAL_POSTGRES_PORT}/thechat",
            ),
            "THECHAT_E2E_REDIS_URL": explicit_env_or_default(
                "THECHAT_E2E_REDIS_URL",
                f"redis://localhost:{APPROVAL_REDIS_PORT}",
            ),
            "HERMES_APPROVAL_E2E_MODEL_PORT": explicit_env_or_default(
                "HERMES_APPROVAL_E2E_MODEL_PORT",
                APPROVAL_MODEL_PORT,
            ),
            "HERMES_APPROVAL_E2E_WEBHOOK_PORT": explicit_env_or_default(
                "HERMES_APPROVAL_E2E_WEBHOOK_PORT",
                APPROVAL_WEBHOOK_PORT,
            ),
            "HERMES_E2E_SOURCE_DIR": explicit_env_or_default(
                "HERMES_E2E_SOURCE_DIR",
                str(ROOT.parent / "hermes-agent"),
            ),
        },
        # Real Hermes + real Tauri UI, with a deterministic local model fixture.
        "opt_in": True,
        # Command-capable desktop E2E: require the suite name, never broad --all.
        "explicit_only": True,
        "timeout": 600,
    },
    {
        "name": "hermes-requests",
        "cmd": ["python3", "scripts/e2e/hermes-bot-requests-flow.py"],
        "env": {
            "THECHAT_E2E_API_PORT": REQUESTS_API_PORT,
            "THECHAT_E2E_POSTGRES_PORT": REQUESTS_POSTGRES_PORT,
            "THECHAT_E2E_REDIS_PORT": REQUESTS_REDIS_PORT,
            "THECHAT_E2E_DATABASE_URL": explicit_env_or_default(
                "THECHAT_E2E_DATABASE_URL",
                f"postgres://thechat:thechat@localhost:{REQUESTS_POSTGRES_PORT}/thechat",
            ),
            "THECHAT_E2E_REDIS_URL": explicit_env_or_default(
                "THECHAT_E2E_REDIS_URL",
                f"redis://localhost:{REQUESTS_REDIS_PORT}",
            ),
            "HERMES_REQUESTS_E2E_MODEL_PORT": REQUESTS_MODEL_PORT,
            "HERMES_REQUESTS_E2E_WEBHOOK_PORT": REQUESTS_WEBHOOK_PORT,
            "HERMES_E2E_SOURCE_DIR": explicit_env_or_default(
                "HERMES_E2E_SOURCE_DIR",
                str(ROOT.parent / "hermes-agent"),
            ),
        },
        # Real Hermes Gateway (webhook + polling), real API/worker/Postgres/Redis,
        # deterministic local model. Runs a real dangerous-command approval.
        "opt_in": True,
        "explicit_only": True,
        "timeout": 900,
    },
    {
        "name": "attachments-ui",
        "cmd": ["python3", "scripts/e2e/attachments-ui-flow.py"],
        "env": {"ATTACHMENT_E2E_REQUIRE_EVIDENCE": "1"},
        # Real compiled Tauri UI plus disposable local Postgres, Redis, and
        # LocalStack S3. Keep it explicit because it downloads service images
        # and performs a full native build.
        "opt_in": True,
        "explicit_only": True,
        "timeout": 1500,
    },
]


@dataclass
class Result:
    name: str
    returncode: int
    output: str
    duration: float


def _register_suite_group(pid: int) -> None:
    with _ACTIVE_SUITE_GROUPS_LOCK:
        _ACTIVE_SUITE_GROUPS.add(pid)


def _unregister_suite_group(pid: int) -> None:
    with _ACTIVE_SUITE_GROUPS_LOCK:
        _ACTIVE_SUITE_GROUPS.discard(pid)


def _signal_active_suite_groups(signum: int) -> None:
    with _ACTIVE_SUITE_GROUPS_LOCK:
        groups = tuple(_ACTIVE_SUITE_GROUPS)
    for pid in groups:
        try:
            os.killpg(pid, signum)
        except ProcessLookupError:
            _unregister_suite_group(pid)


def _forward_suite_shutdown(signum: int) -> None:
    _signal_active_suite_groups(signum)

    def force_kill() -> None:
        time.sleep(30)
        _signal_active_suite_groups(signal.SIGKILL)

    threading.Thread(target=force_kill, name="suite-shutdown-watchdog", daemon=True).start()


def run_suite(suite: dict) -> Result:
    env = {**os.environ, **suite.get("env", {})}
    start = time.monotonic()
    timeout = suite.get("timeout")
    timed_out = False
    proc = subprocess.Popen(
        suite["cmd"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        cwd=ROOT,
        start_new_session=True,
    )
    _register_suite_group(proc.pid)
    try:
        if timeout is None:
            stdout, stderr = proc.communicate()
        else:
            try:
                stdout, stderr = proc.communicate(timeout=float(timeout))
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    stdout, stderr = proc.communicate(timeout=30)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    stdout, stderr = proc.communicate()
    finally:
        _unregister_suite_group(proc.pid)
    returncode = 124 if timed_out else proc.returncode

    duration = time.monotonic() - start
    output = stdout
    if stderr:
        output += stderr
    if timed_out:
        output += f"\nSuite exceeded its {timeout}s wall-clock timeout."
    return Result(
        name=suite["name"],
        returncode=returncode,
        output=output.strip(),
        duration=duration,
    )


def _http_json(method: str, url: str, *, json_body: dict | None = None,
                form_body: dict | None = None) -> dict:
    """Minimal HTTP helper using only stdlib."""
    if json_body is not None:
        data = json.dumps(json_body).encode()
        content_type = "application/json"
    elif form_body is not None:
        data = urlencode(form_body).encode()
        content_type = "application/x-www-form-urlencoded"
    else:
        data = None
        content_type = None
    headers = {"User-Agent": "thechat-test/1.0"}
    if content_type:
        headers["Content-Type"] = content_type
    req = Request(url, data=data, headers=headers, method=method)
    with urlopen(req) as resp:
        return json.loads(resp.read())


def _parse_jwt_claims(token: str) -> dict:
    """Decode JWT payload (no signature verification — we trust the issuer)."""
    payload = token.split(".")[1]
    # Restore base64url → base64
    payload = payload.replace("-", "+").replace("_", "/")
    payload += "=" * ((4 - len(payload) % 4) % 4)
    return json.loads(base64.b64decode(payload))


def _extract_account_id(tokens: dict) -> str:
    """Extract chatgpt_account_id from id_token or access_token JWT claims."""
    for key in ("id_token", "access_token"):
        tok = tokens.get(key)
        if not tok:
            continue
        try:
            claims = _parse_jwt_claims(tok)
            if isinstance(claims.get("chatgpt_account_id"), str):
                return claims["chatgpt_account_id"]
            orgs = claims.get("organizations")
            if isinstance(orgs, list) and orgs and "id" in orgs[0]:
                return orgs[0]["id"]
        except Exception:
            continue
    return ""


def _refresh_tokens(refresh_token: str) -> dict:
    """Refresh access token using refresh_token grant."""
    return _http_json("POST", f"{CODEX_ISSUER}/oauth/token", form_body={
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": CODEX_CLIENT_ID,
    })


def load_codex_credentials() -> dict | None:
    """Load and auto-refresh Codex credentials from .test-credentials.json.

    Returns dict with access_token, account_id (ready to use) or None.
    """
    if not CREDENTIALS_FILE.exists():
        return None
    creds = json.loads(CREDENTIALS_FILE.read_text())
    if not creds.get("access_token") or not creds.get("refresh_token"):
        return None

    # Refresh if within 60s of expiry
    expires_at = creds.get("expires_at", 0)
    if time.time() > expires_at - 60:
        try:
            tokens = _refresh_tokens(creds["refresh_token"])
            account_id = _extract_account_id(tokens) or creds.get("account_id", "")
            new_expires_at = time.time() + tokens.get("expires_in", 3600)
            creds = {
                "access_token": tokens["access_token"],
                "refresh_token": tokens["refresh_token"],
                "account_id": account_id,
                "expires_at": new_expires_at,
            }
            CREDENTIALS_FILE.write_text(json.dumps(creds, indent=2) + "\n")
        except Exception as e:
            print(f"\033[31mFailed to refresh Codex token: {e}\033[0m")
            print("Run 'python3 scripts/test.py init' to re-authenticate.")
            return None

    return creds


def cmd_init():
    """Run the OpenAI device auth flow and save credentials for testing."""
    print("Starting OpenAI Codex device authentication...\n")

    # Step 1: Request device code
    device = _http_json("POST", f"{CODEX_ISSUER}/api/accounts/deviceauth/usercode",
                        json_body={"client_id": CODEX_CLIENT_ID})
    device_auth_id = device["device_auth_id"]
    user_code = device["user_code"]
    interval = max(int(device.get("interval", 5)), 5)

    print(f"  Your code: \033[1;36m{user_code}\033[0m\n")
    print(f"  Go to: \033[4m{CODEX_VERIFICATION_URL}\033[0m")
    print(f"  Enter the code above and authorize the app.\n")

    print("Waiting for authorization", end="", flush=True)

    # Step 2: Poll until authorized
    while True:
        time.sleep(interval)
        print(".", end="", flush=True)
        try:
            poll_result = _http_json(
                "POST", f"{CODEX_ISSUER}/api/accounts/deviceauth/token",
                json_body={
                    "client_id": CODEX_CLIENT_ID,
                    "device_auth_id": device_auth_id,
                    "user_code": user_code,
                })
            # Success — got authorization_code
            break
        except Exception as e:
            err_str = str(e)
            # These are expected while waiting
            if "authorization_pending" in err_str or "slow_down" in err_str or "403" in err_str:
                continue
            print(f"\n\033[31mPoll error: {e}\033[0m")
            sys.exit(1)

    print(" authorized!\n")

    # Step 3: Exchange code for tokens
    auth_code = poll_result["authorization_code"]
    code_verifier = poll_result["code_verifier"]

    tokens = _http_json("POST", f"{CODEX_ISSUER}/oauth/token", form_body={
        "grant_type": "authorization_code",
        "code": auth_code,
        "redirect_uri": f"{CODEX_ISSUER}/deviceauth/callback",
        "client_id": CODEX_CLIENT_ID,
        "code_verifier": code_verifier,
    })

    account_id = _extract_account_id(tokens)
    expires_at = time.time() + tokens.get("expires_in", 3600)

    # Step 4: Save credentials
    creds = {
        "access_token": tokens["access_token"],
        "refresh_token": tokens["refresh_token"],
        "account_id": account_id,
        "expires_at": expires_at,
    }
    CREDENTIALS_FILE.write_text(json.dumps(creds, indent=2) + "\n")

    print(f"\033[32mAuthentication successful!\033[0m")
    print(f"  Account ID: {account_id}")
    print(f"  Credentials saved to: {CREDENTIALS_FILE.relative_to(ROOT)}")
    print(f"\n  These credentials will auto-refresh when used by tests.")


def main():
    start = time.monotonic()

    args = sys.argv[1:]

    # Handle 'init' subcommands
    if args and args[0] == "init":
        cmd_init()
        return
    run_all = "--all" in args
    names = {a for a in args if not a.startswith("-")}

    suites = SUITES
    if names:
        unknown = names - {s["name"] for s in SUITES}
        if unknown:
            print(f"Unknown suites: {', '.join(unknown)}")
            print(f"Available: {', '.join(s['name'] for s in SUITES)}")
            sys.exit(1)
        suites = [s for s in SUITES if s["name"] in names]
    elif run_all:
        suites = [s for s in suites if not s.get("explicit_only")]
    else:
        # Exclude opt-in suites unless explicitly named. Command-capable suites
        # marked explicit_only are also excluded from broad --all.
        suites = [s for s in suites if not s.get("opt_in")]

    # Integration tests talk to a real API. Use the running dev backend when there
    # is one; otherwise start a disposable API on a free loopback port (stopped
    # at exit) so the suite is not silently skipped.
    disposable_backend: subprocess.Popen | None = None
    if any(s["name"] == "integration" for s in suites) and not is_backend_running():
        started = None
        if is_postgres_running() and is_redis_running():
            started = start_disposable_backend()
        if started is None:
            print(
                f"\033[33mSkipping integration tests: no backend on localhost:{BACKEND_PORT} "
                f"and a disposable one could not start (needs PostgreSQL and Redis)\033[0m"
            )
            suites = [s for s in suites if s["name"] != "integration"]
            if not suites:
                sys.exit(0)
        else:
            disposable_backend, port = started
            for s in suites:
                if s["name"] == "integration":
                    s["env"] = {
                        **s.get("env", {}),
                        "THECHAT_BACKEND_PORT": str(port),
                        "THECHAT_BACKEND_URL": f"http://127.0.0.1:{port}",
                    }
            print(f"  (integration: disposable API on 127.0.0.1:{port})")

    # Skip API tests if PostgreSQL is not reachable
    if any(s["name"] == "api" for s in suites) and not is_postgres_running():
        print(
            "\033[33mSkipping API tests: "
            "PostgreSQL is not reachable\033[0m"
        )
        suites = [s for s in suites if s["name"] != "api"]
        if not suites:
            sys.exit(0)

    # Skip API tests if Redis is not reachable. Redis backs BullMQ integration
    # tests and the multi-pod websocket realtime bus.
    if any(s["name"] == "api" for s in suites) and not is_redis_running():
        print(
            "\033[33mSkipping API tests: "
            "Redis is not reachable\033[0m"
        )
        suites = [s for s in suites if s["name"] != "api"]
        if not suites:
            sys.exit(0)

    # Load Codex credentials for the codex suite
    if any(s["name"] == "codex" for s in suites):
        creds = load_codex_credentials()
        if not creds:
            print(
                "\033[33mSkipping codex tests: "
                "no credentials (run 'python3 scripts/test.py init' first)\033[0m"
            )
            suites = [s for s in suites if s["name"] != "codex"]
            if not suites:
                sys.exit(0)
        else:
            for s in suites:
                if s["name"] == "codex":
                    s["env"] = {
                        "CODEX_ACCESS_TOKEN": creds["access_token"],
                        "CODEX_ACCOUNT_ID": creds.get("account_id", ""),
                    }

    cpu_count = available_cpu_count()
    worker_count = suite_worker_count(len(suites), cpu_count=cpu_count)
    # Vitest suites run their own worker pools: give each its share of the CPUs
    # so concurrent suites do not oversubscribe the host. An explicit
    # VITEST_MAX_WORKERS (an integer; Vitest reads it after its config) wins.
    vitest_workers = os.environ.get("VITEST_MAX_WORKERS") or str(
        max(1, cpu_count // max(1, worker_count))
    )
    for s in suites:
        if s.get("vitest"):
            s["env"] = {**s.get("env", {}), "VITEST_MAX_WORKERS": vitest_workers}
    print(f"Running {len(suites)} test suite(s): {', '.join(s['name'] for s in suites)}")
    print(
        f"  (using {worker_count} concurrent suite worker(s) "
        f"for {cpu_count} available CPU(s), {vitest_workers} Vitest worker(s) per suite)"
    )
    if not run_all:
        opt_in_names = ", ".join(
            s["name"]
            for s in SUITES
            if s.get("opt_in") and not s.get("explicit_only")
        )
        explicit_names = ", ".join(
            s["name"] for s in SUITES if s.get("explicit_only")
        )
        print(f"  (pass --all to include opt-in suites: {opt_in_names})")
        print(f"  (run command-capable suites explicitly: {explicit_names})")
    print()

    results: list[Result] = []
    interrupted_signal: int | None = None
    previous_handlers = {
        signum: signal.getsignal(signum) for signum in (signal.SIGINT, signal.SIGTERM)
    }

    def handle_shutdown(signum, _frame):
        nonlocal interrupted_signal
        if interrupted_signal is not None:
            _signal_active_suite_groups(signal.SIGKILL)
            raise KeyboardInterrupt
        interrupted_signal = signum
        _forward_suite_shutdown(signum)
        raise KeyboardInterrupt

    for signum in previous_handlers:
        signal.signal(signum, handle_shutdown)
    pool = ThreadPoolExecutor(max_workers=worker_count)
    interrupted = False
    try:
        futures = {pool.submit(run_suite, s): s["name"] for s in suites}
        for future in as_completed(futures):
            result = future.result()
            results.append(result)
            status = "\033[32mPASS\033[0m" if result.returncode == 0 else "\033[31mFAIL\033[0m"
            print(f"  {status}  {result.name} ({result.duration:.1f}s)")
    except KeyboardInterrupt:
        interrupted = True
        _signal_active_suite_groups(signal.SIGTERM)
    finally:
        try:
            pool.shutdown(wait=True, cancel_futures=interrupted)
        finally:
            stop_disposable_backend(disposable_backend)
            for signum, handler in previous_handlers.items():
                signal.signal(signum, handler)

    if interrupted_signal is not None:
        print("\nInterrupted; bounded suites were asked to clean up.", file=sys.stderr)
        sys.exit(128 + interrupted_signal)

    total = time.monotonic() - start
    failed = [r for r in results if r.returncode != 0]
    passed = len(results) - len(failed)

    if failed:
        for r in failed:
            print()
            print(f"\033[31m{'=' * 60}\033[0m")
            print(f"\033[31m FAILED: {r.name}\033[0m")
            print(f"\033[31m{'=' * 60}\033[0m")
            print(r.output)

    print()
    if not failed:
        print(f"\033[32mAll {passed} suite(s) passed\033[0m in {total:.1f}s")
    else:
        print(
            f"\033[31m{len(failed)} failed\033[0m, {passed} passed in {total:.1f}s"
        )
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
