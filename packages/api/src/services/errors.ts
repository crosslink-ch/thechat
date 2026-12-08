export class ServiceError extends Error {
  constructor(
    message: string,
    public status: number,
    public readonly code?: string,
  ) {
    super(message);
  }
}
