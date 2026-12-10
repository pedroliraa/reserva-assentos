// Efeito colateral de propósito: precisa ser o PRIMEIRO import do main.ts,
// antes de http, express e mongodb serem carregados.
import { startTelemetry } from '../telemetry/start-telemetry';

startTelemetry('api');
