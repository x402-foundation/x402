import { spawn, type ChildProcess } from 'child_process';
import { createInterface, type Interface as ReadlineInterface } from 'readline';
import { BaseProxy, RunConfig } from '../proxy-base';
import { loadComponentConfig } from '../component';
import { ClientConfig, ClientProxy } from '../types';
import { forwardConfigEnv, forwardRoleCredentials, injectNetworkEnv } from '../env';
import { errorLog, verboseLog } from '../logger';

export interface ClientCallResult {
  success: boolean;
  data?: any;
  status_code?: number;
  payment_response?: any;
  error?: string;
  exitCode?: number;
}

type WorkerFrame = {
  __x402Worker?: boolean;
  ready?: boolean;
  id?: number;
  success?: boolean;
  data?: any;
  error?: string;
  status_code?: number;
};

type PendingWorkerRequest = {
  resolve: (result: ClientCallResult) => void;
};

const WORKER_PER_REQUEST_ENV_KEYS = [
  'RESOURCE_SERVER_URL',
  'ENDPOINT_PATH',
  'BATCH_SETTLEMENT_CHANNEL',
  'BATCH_SETTLEMENT_PHASE',
  'EVM_BATCH_SETTLEMENT_CHANNEL',
  'EVM_BATCH_SETTLEMENT_PHASE',
  'CLIENT_EVM_BATCH_SETTLEMENT_VOUCHER_SIGNER_PRIVATE_KEY',
  'CLIENT_SVM_SERVER_SIGNED_OPERATORS',
] as const;

export class GenericClientProxy extends BaseProxy implements ClientProxy {
  private workerProcess: ChildProcess | null = null;
  private workerReadline: ReadlineInterface | null = null;
  private workerReadyPromise: Promise<ChildProcess> | null = null;
  private pendingRequests = new Map<number, PendingWorkerRequest>();
  private nextRequestId = 0;

  constructor(directory: string) {
    // For clients, we don't wait for a ready log since they're one-shot processes
    super(directory, '');
  }

  private supportsWorkerMode(): boolean {
    const normalized = this.directory.replace(/\\/g, '/');
    if (normalized.includes('/legacy/')) {
      return false;
    }
    return (
      normalized.endsWith('/clients/typescript/http/fetch') ||
      normalized.endsWith('/clients/typescript/http/axios')
    );
  }

  private async ensureWorker(env: Record<string, string>): Promise<ChildProcess> {
    if (
      this.workerProcess &&
      this.workerProcess.exitCode === null &&
      this.workerProcess.signalCode === null &&
      this.workerReadyPromise
    ) {
      return this.workerReadyPromise;
    }

    const command = this.getRunCommand();
    const startupEnv: Record<string, string | undefined> = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      ...env,
    };
    for (const key of WORKER_PER_REQUEST_ENV_KEYS) {
      delete startupEnv[key];
    }

    const child = spawn(command[0], [...command.slice(1), '--worker'], {
      env: startupEnv as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.directory,
    });
    this.workerProcess = child;

    let stderr = '';
    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    this.workerReadline = rl;

    let readySettled = false;
    let resolveReady!: (proc: ChildProcess) => void;
    let rejectReady!: (err: Error) => void;

    const readyPromise = new Promise<ChildProcess>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this.workerReadyPromise = readyPromise;

    const readyTimer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true;
        rejectReady(
          new Error(
            `Client worker [${this.directory}] timed out waiting to become ready${stderr ? `\n${stderr.trim()}` : ''}`,
          ),
        );
      }
    }, 30_000);

    const failAllPending = (reason: string) => {
      for (const [id, pending] of this.pendingRequests) {
        this.pendingRequests.delete(id);
        pending.resolve({ success: false, error: reason });
      }
    };

    const cleanupWorker = (reason: string) => {
      clearTimeout(readyTimer);
      if (this.workerReadline === rl) {
        rl.close();
        this.workerReadline = null;
      }
      if (this.workerProcess === child) {
        this.workerProcess = null;
        this.workerReadyPromise = null;
      }
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(reason));
      }
      failAllPending(reason);
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      verboseLog(`[${this.directory}] worker stdout: ${trimmed}`);

      let frame: WorkerFrame;
      try {
        frame = JSON.parse(trimmed) as WorkerFrame;
      } catch {
        return;
      }
      if (!frame.__x402Worker) {
        return;
      }
      if (frame.ready) {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          resolveReady(child);
        }
        return;
      }
      if (typeof frame.id === 'number') {
        const pending = this.pendingRequests.get(frame.id);
        if (!pending) return;
        this.pendingRequests.delete(frame.id);
        if (frame.success && frame.data) {
          pending.resolve({
            success: true,
            data: frame.data.data,
            status_code: frame.data.status_code,
            payment_response: frame.data.payment_response,
            exitCode: 0,
          });
        } else {
          pending.resolve({
            success: false,
            error: frame.error || 'Client worker execution failed',
            status_code: frame.status_code,
            exitCode: 1,
          });
        }
      }
    });

    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      stderr += text;
      verboseLog(`[${this.directory}] worker stderr: ${text}`);
    });

    child.on('error', (error: Error) => {
      errorLog(`[${this.directory}] Worker error: ${error.message}`);
      cleanupWorker(`Client worker error: ${error.message}`);
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      const tail = stderr.trim();
      cleanupWorker(
        tail
          ? `Client worker exited with ${detail}\n${tail}`
          : `Client worker exited with ${detail}`,
      );
    });

    return readyPromise;
  }

  private async callViaWorker(env: Record<string, string>): Promise<ClientCallResult> {
    const worker = await this.ensureWorker(env);
    const id = ++this.nextRequestId;

    return new Promise<ClientCallResult>((resolve) => {
      this.pendingRequests.set(id, { resolve });
      const payload = `${JSON.stringify({ id, env })}\n`;
      worker.stdin!.write(payload, (err) => {
        if (err) {
          const pending = this.pendingRequests.get(id);
          if (pending) {
            this.pendingRequests.delete(id);
            pending.resolve({ success: false, error: `Failed to write to client worker: ${err.message}` });
          }
        }
      });
    });
  }

  async call(config: ClientConfig): Promise<ClientCallResult> {
    try {
      const isV1Client = this.directory.includes('legacy/');

      const baseEnv: Record<string, string> = {
        ...forwardRoleCredentials('client'),
        ...injectNetworkEnv(config.networks, { legacyV1: isV1Client }),
        RESOURCE_SERVER_URL: config.serverUrl,
        ENDPOINT_PATH: config.endpointPath,
        ...(config.batchSettlement
          ? {
              // Family-neutral names; the EVM_ aliases stay for the Go and
              // Python clients, which only run batch-settlement on EVM.
              BATCH_SETTLEMENT_CHANNEL: config.batchSettlement.channelSalt,
              BATCH_SETTLEMENT_PHASE: config.batchSettlement.phase,
              EVM_BATCH_SETTLEMENT_CHANNEL: config.batchSettlement.channelSalt,
              EVM_BATCH_SETTLEMENT_PHASE: config.batchSettlement.phase,
              ...(config.batchSettlement.voucherSignerPrivateKey
                ? {
                    CLIENT_EVM_BATCH_SETTLEMENT_VOUCHER_SIGNER_PRIVATE_KEY:
                      config.batchSettlement.voucherSignerPrivateKey,
                  }
                : {}),
              ...(config.batchSettlement.svmServerSignedOperators
                ? {
                    CLIENT_SVM_SERVER_SIGNED_OPERATORS:
                      config.batchSettlement.svmServerSignedOperators,
                  }
                : {}),
            }
          : {}),
      };

      const env = forwardConfigEnv(this.loadConfig(), baseEnv);

      if (this.supportsWorkerMode()) {
        return await this.callViaWorker(env);
      }

      const runConfig: RunConfig = { env };

      // For one-shot clients, run the process and wait for it to complete
      const result = await this.runOneShotProcess(runConfig);

      // Convert ProcessResult to ClientCallResult
      if (result.success && result.data) {
        return {
          success: true,
          data: result.data.data,
          status_code: result.data.status_code,
          payment_response: result.data.payment_response,
          exitCode: result.exitCode,
        };
      }

      return {
        success: false,
        error: result.error,
        exitCode: result.exitCode,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Force stop any one-shot client process. Persistent workers stay alive
   * across scenarios and are closed during suite teardown via {@link shutdown}.
   */
  async forceStop(): Promise<void> {
    await this.stopProcess();
  }

  /** Gracefully shut down the persistent worker process if running. */
  async shutdown(): Promise<void> {
    const child = this.workerProcess;
    if (!child) {
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      this.workerProcess = null;
      this.workerReadyPromise = null;
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let fallbackTimer: NodeJS.Timeout | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        child.removeListener('close', finish);
        child.removeListener('exit', finish);
        if (this.workerProcess === child) {
          this.workerProcess = null;
          this.workerReadyPromise = null;
        }
        resolve();
      };

      child.once('close', finish);
      child.once('exit', finish);

      try {
        child.stdin?.end();
      } catch {
        // Ignore broken pipe
      }

      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
            finish();
          }
        }
      }, 2000);

      fallbackTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        finish();
      }, 4000);
    });
  }

  private loadConfig(): any {
    return loadComponentConfig(this.directory);
  }
}
