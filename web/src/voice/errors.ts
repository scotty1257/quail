/**
 * What to tell the owner when the microphone or a voice request fails, in a plain sentence that says what to do. The
 * browser's DOMException names say why getUserMedia failed; anything else is shown with its own message, which for a
 * request is the engine's sentence.
 */
export function voiceErrorText(error: unknown): string {
  const name = (error as { name?: unknown } | undefined)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return "Quail can't use the microphone. Allow it in System Settings ▸ Privacy & Security ▸ Microphone (Quail app) or in the browser's site settings.";
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'There is no microphone to record from. Connect one and try again.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'The microphone is busy or stopped working. Close other apps using it and try again.';
  }
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' && message ? message : 'Voice stopped working. Try again.';
}
