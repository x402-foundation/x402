import { spawn, ChildProcess } from 'child_process';
import { resolveRunCommand } from './component';
import { verboseLog, errorLog } from './logger';

export interface RunConfig {
  port?: number;
  env?: Record<string, string>;
  /**
   * Env var names to remove from the spawned process's env even though they're
   * inherited from the parent process (e.g. loaded from e2e/.env). Needed
   * because `env` below is merged on top of `process.env`, not used in isolation.
   */
  unsetEnv?: string[];
  [key: string]: any;
}

/** Merge the parent env with overrides, then strip any explicitly excluded keys. */
function buildChildEnv(config: RunConfig): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    ...process.env,
    // Ensure Python servers/facilitators flush ready logs immediately when stdout is piped.
    PYTHONUNBUFFERED: '1',
    ...config.env,
  };
  for (const key of config.unsetEnv ?? []) {
    delete env[key];
  }
  return env as NodeJS.ProcessEnv;
}

export interface StartProcessOptions {
  /** Optional readiness probe raced against readyLog detection (e.g. GET /health). */
  readyCheck?: () => Promise<boolean>;
  /** Safety upper bound in ms before failing/resolving startup (default: 30_000). */
  startupTimeoutMs?: number;
}

export interface ProcessResult {
  success: boolean;
  data?: any;
  error?: string;
  exitCode?: number;
}

export abstract class BaseProxy {
  protected process: ChildProcess | null = null;
  protected directory: string;
  protected readyLog: string;

  constructor(directory: string, readyLog: string) {
    this.directory = directory;
    this.readyLog = readyLog;
  }

  protected getRunCommand(): string[] {
    return resolveRunCommand(this.directory);
  }

  protected async startProcess(config: RunConfig, options?: StartProcessOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const command = this.getRunCommand();
      const env = buildChildEnv(config);

      const child = spawn(command[0], command.slice(1), {
        env,
        stdio: 'pipe',
        cwd: this.directory
      });
      this.process = child;

      let stdout = '';
      let stderr = '';
      let settled = false;
      let probeTimer: NodeJS.Timeout | undefined;
      let safetyTimer: NodeJS.Timeout | undefined;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (probeTimer) clearTimeout(probeTimer);
        if (safetyTimer) clearTimeout(safetyTimer);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const checkReadyLog = (chunk: string) => {
        if (this.readyLog && chunk.includes(this.readyLog)) {
          finish();
        }
      };

      child.stdout?.on('data', (data) => {
        const text = data.toString();
        stdout += text;
        verboseLog(`[${this.directory}] stdout: ${text}`);
        checkReadyLog(stdout);
      });

      child.stderr?.on('data', (data) => {
        const text = data.toString();
        stderr += text;
        verboseLog(`[${this.directory}] stderr: ${text}`);
        // Go's log.Println writes ready logs to stderr.
        checkReadyLog(stderr);
      });

      child.on('error', (error) => {
        errorLog(`[${this.directory}] Error: ${error}`);
        finish(error);
      });

      child.on('exit', (code, signal) => {
        if (!settled) {
          const stderrTail = stderr.trim();
          const exitDesc = signal ? `signal ${signal}` : `code ${code}`;
          const errorMsg = `Process exited with ${exitDesc} during startup`;
          errorLog(`[${this.directory}] ${errorMsg}`);
          if (stderrTail) {
            errorLog(`[${this.directory}] stderr:\n${stderrTail}`);
          }
          finish(new Error(stderrTail ? `${errorMsg}\n${stderrTail}` : errorMsg));
        } else if (code !== 0 && code !== null) {
          // Already resolved, just log for debugging
          errorLog(`[${this.directory}] Process exited with code ${code}`);
        }
      });

      if (options?.readyCheck) {
        const pollReady = async () => {
          if (settled || child.exitCode !== null || child.signalCode !== null) {
            return;
          }
          try {
            if (await options.readyCheck!()) {
              finish();
              return;
            }
          } catch {
            // Keep polling until ready, exit, or safety deadline
          }
          if (!settled) {
            probeTimer = setTimeout(pollReady, 100);
          }
        };
        probeTimer = setTimeout(pollReady, 100);
      }

      // Upper-bound safety deadline so a hung child never deadlocks startup forever.
      const startupTimeoutMs = options?.startupTimeoutMs ?? 30_000;
      safetyTimer = setTimeout(() => {
        if (!settled) {
          if (options?.readyCheck) {
            const stderrTail = stderr.trim();
            const msg = `Process timed out waiting to become ready after ${startupTimeoutMs}ms`;
            finish(new Error(stderrTail ? `${msg}\n${stderrTail}` : msg));
          } else {
            finish();
          }
        }
      }, startupTimeoutMs);
    });
  }

  protected waitForExit(timeoutMs = 3000): Promise<boolean> {
    const child = this.process;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (child && this.process === child) {
        this.process = null;
      }
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = (exited: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.removeListener('close', onExit);
        child.removeListener('exit', onExit);
        if (exited && this.process === child) {
          this.process = null;
        }
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      child.once('close', onExit);
      child.once('exit', onExit);
    });
  }

  protected async stopProcess(): Promise<void> {
    const child = this.process;
    if (!child) {
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      this.process = null;
      return;
    }

    return new Promise((resolve) => {
      let settled = false;
      let forceKillTimeout: NodeJS.Timeout | undefined;
      let fallbackTimeout: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (forceKillTimeout) clearTimeout(forceKillTimeout);
        if (fallbackTimeout) clearTimeout(fallbackTimeout);
        child.removeListener('close', cleanup);
        child.removeListener('exit', cleanup);
        if (this.process === child) {
          this.process = null;
        }
        resolve();
      };

      // Attach listeners before SIGTERM so fast exits are never missed.
      child.once('close', cleanup);
      child.once('exit', cleanup);

      try {
        child.kill('SIGTERM');
      } catch {
        cleanup();
        return;
      }

      if (child.exitCode !== null || child.signalCode !== null) {
        cleanup();
        return;
      }

      // Force kill after 3 seconds if SIGTERM was ignored.
      forceKillTimeout = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            cleanup();
          }
        }
      }, 3000);

      // Upper-bound safety fallback.
      fallbackTimeout = setTimeout(cleanup, 5000);
    });
  }

  protected async runOneShotProcess(config: RunConfig): Promise<ProcessResult> {
    return new Promise((resolve) => {
      const command = this.getRunCommand();
      const processEnv = buildChildEnv(config);

      const childProcess = spawn(command[0], command.slice(1), {
        env: processEnv,
        stdio: 'pipe',
        cwd: this.directory
      });

      let stdout = '';
      let stderr = '';

      childProcess.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
        verboseLog(`[${this.directory}] stdout: ${data.toString()}`);
      });

      childProcess.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
        verboseLog(`[${this.directory}] stderr: ${data.toString()}`);
      });

      childProcess.on('close', (code: number | null) => {
        // Try to find JSON in stdout regardless of exit code
        try {
          const lines = stdout.split('\n');
          const jsonLine = lines.find(line => line.trim().startsWith('{'));
          if (jsonLine) {
            const result = JSON.parse(jsonLine);
            if (code === 0) {
              resolve({ success: true, data: result, exitCode: code });
            } else {
              // Non-zero exit but we have JSON error details
              const errorMsg = result.error || `Process exited with code ${code}`;
              resolve({ success: false, error: errorMsg, exitCode: code || undefined });
            }
            return;
          }
        } catch (error) {
          // Failed to parse JSON, fall through to default error handling
        }

        // No JSON found or parse failed
        if (code === 0) {
          resolve({ success: false, error: 'No JSON result found', exitCode: code });
        } else {
          resolve({ success: false, error: stderr || `Process exited with code ${code}`, exitCode: code || undefined });
        }
      });

      childProcess.on('error', (error: Error) => {
        errorLog(`[${this.directory}] Process error: ${error.message}`);
        resolve({ success: false, error: error.message });
      });
    });
  }
}
