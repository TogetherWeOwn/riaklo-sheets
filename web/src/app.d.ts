import type { WorkerEnv } from '#lib/server/platform.ts';

declare global {
  namespace App {
    interface Error { message: string; requestId: string }
    interface Locals { requestId: string; env: WorkerEnv }
  }
}

export {};
