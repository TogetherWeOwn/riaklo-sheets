import type { WorkerEnv } from '#lib/server/platform.ts';

declare global {
  namespace App {
    interface Error { message: string; requestId: string; retry?: 'signin' | 'open'; canExportSaved?: boolean }
    interface Locals {
      requestId: string;
      env: WorkerEnv;
      retrySave?: boolean;
      verifiedSession?: boolean;
      dataFailureStatus?: number;
      deniedSave?: { signedIn: boolean; canExportSaved: boolean };
    }
  }
}

export {};
