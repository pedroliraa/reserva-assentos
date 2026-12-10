/**
 * Mensagem legível de um erro para log. AggregateError (ex.: ECONNREFUSED em
 * IPv4 e IPv6) vem com message vazia, então junta as mensagens internas.
 * Checa a forma, não a classe: erros de outro realm (vm do Jest) falham no
 * instanceof.
 */
export function describeError(error: unknown): string {
  if (typeof error !== 'object' || error === null) return String(error);
  const { message, name, errors } = error as {
    message?: string;
    name?: string;
    errors?: unknown;
  };
  if (Array.isArray(errors) && errors.length > 0) {
    return errors.map(describeError).join('; ');
  }
  return message || name || 'erro sem mensagem';
}
