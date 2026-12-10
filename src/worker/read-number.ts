import { ConfigService } from '@nestjs/config';

/**
 * Lê uma variável de ambiente numérica. Sem `fallback`, a variável é
 * obrigatória. Valor que não é número impede o worker de subir.
 */
export function readNumber(
  config: ConfigService,
  name: string,
  fallback?: number,
): number {
  const raw =
    fallback === undefined
      ? config.getOrThrow<string>(name)
      : config.get<string>(name);
  if (raw === undefined || raw === '') return fallback as number;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} não é um número.`);
  return value;
}
