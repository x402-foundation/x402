import type { HTTPAdapter } from "./x402HTTPResourceServer";

/**
 * HTTPAdapter for a Fetch API `Request`, for runtimes and frameworks whose
 * handlers receive one (Cloudflare Workers, Bun, Deno, SvelteKit, Remix and
 * similar).
 */
export class FetchRequestAdapter implements HTTPAdapter {
  private readonly url: URL;

  /**
   * Creates a new FetchRequestAdapter instance.
   *
   * @param request - The Fetch API request
   */
  constructor(private readonly request: Request) {
    this.url = new URL(request.url);
  }

  /**
   * Gets a header value from the request.
   *
   * @param name - The header name
   * @returns The header value or undefined
   */
  getHeader(name: string): string | undefined {
    return this.request.headers.get(name) ?? undefined;
  }

  /**
   * Gets the HTTP method of the request.
   *
   * @returns The HTTP method
   */
  getMethod(): string {
    return this.request.method;
  }

  /**
   * Gets the path of the request.
   *
   * @returns The request path
   */
  getPath(): string {
    return this.url.pathname;
  }

  /**
   * Gets the full URL of the request.
   *
   * @returns The full request URL
   */
  getUrl(): string {
    return this.request.url;
  }

  /**
   * Gets the Accept header from the request.
   *
   * @returns The Accept header value or empty string
   */
  getAcceptHeader(): string {
    return this.request.headers.get("Accept") ?? "";
  }

  /**
   * Gets the User-Agent header from the request.
   *
   * @returns The User-Agent header value or empty string
   */
  getUserAgent(): string {
    return this.request.headers.get("User-Agent") ?? "";
  }

  /**
   * Gets all query parameters from the request URL. Repeated keys become arrays.
   *
   * @returns Record of query parameter key-value pairs
   */
  getQueryParams(): Record<string, string | string[]> {
    return Object.fromEntries(
      [...new Set(this.url.searchParams.keys())].map(key => {
        const values = this.url.searchParams.getAll(key);
        return [key, values.length === 1 ? values[0] : values];
      }),
    );
  }

  /**
   * Gets a specific query parameter by name.
   *
   * @param name - The query parameter name
   * @returns The query parameter value(s) or undefined
   */
  getQueryParam(name: string): string | string[] | undefined {
    const values = this.url.searchParams.getAll(name);
    if (values.length === 0) return undefined;
    if (values.length === 1) return values[0];
    return values;
  }

  /**
   * Gets the JSON request body without consuming the original request.
   *
   * @returns Promise resolving to the parsed body, or undefined if it is not JSON
   */
  async getBody(): Promise<unknown> {
    try {
      return await this.request.clone().json();
    } catch {
      return undefined;
    }
  }
}
