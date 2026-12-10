import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Gateway de pagamento simulado: espera uma latência aleatória entre
 * PAYMENT_MIN_LATENCY_MS e PAYMENT_MAX_LATENCY_MS e recusa com probabilidade
 * PAYMENT_DECLINE_RATE. Valores inválidos impedem o worker de subir.
 */
@Injectable()
export class PaymentSimulator {
  private readonly minMs: number;
  private readonly maxMs: number;
  private readonly declineRate: number;

  constructor(config: ConfigService) {
    this.minMs = readNumber(config, 'PAYMENT_MIN_LATENCY_MS');
    this.maxMs = readNumber(config, 'PAYMENT_MAX_LATENCY_MS');
    this.declineRate = readNumber(config, 'PAYMENT_DECLINE_RATE');
    if (this.minMs < 0 || this.maxMs < this.minMs) {
      throw new Error(
        'PAYMENT_MIN_LATENCY_MS e PAYMENT_MAX_LATENCY_MS: exige 0 <= MIN <= MAX.',
      );
    }
    if (this.declineRate < 0 || this.declineRate > 1) {
      throw new Error('PAYMENT_DECLINE_RATE deve estar entre 0 e 1.');
    }
  }

  /** true se o pagamento foi aprovado. */
  async charge(): Promise<boolean> {
    await sleep(this.minMs + Math.random() * (this.maxMs - this.minMs));
    return Math.random() >= this.declineRate;
  }
}

function readNumber(config: ConfigService, name: string): number {
  const value = Number(config.getOrThrow<string>(name));
  if (!Number.isFinite(value)) throw new Error(`${name} não é um número.`);
  return value;
}
