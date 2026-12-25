/** Erreur dont le message est destiné à l'utilisateur. */
export class ContainerError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ContainerError';
    this.code = code;
  }
}

export type ErrorCode =
  | 'too-small'
  | 'bad-credentials'
  | 'invalid-option'
  | 'unsupported-volume'
  | 'truncated'
  | 'corrupt-fs'
  | 'unsupported-file';
