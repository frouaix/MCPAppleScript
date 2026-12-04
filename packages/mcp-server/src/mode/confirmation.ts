export interface ConfirmationService {
  requestConfirmation(
    action: string,
    details: string,
    signal?: AbortSignal,
    requestId?: string | number
  ): Promise<{ confirmed: boolean; message: string }>;
}
