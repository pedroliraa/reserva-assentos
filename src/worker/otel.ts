// Efeito colateral de propósito: primeiro import do main.ts do worker.
import { startTelemetry } from '../telemetry/start-telemetry';

startTelemetry('worker');
