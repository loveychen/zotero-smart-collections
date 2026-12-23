import type { HttpRequestOptions, HttpRequester, HttpResponse } from "../core/types.ts";

/**
 * Zotero 10/11 sandbox-safe HTTP requester using Zotero.HTTP.request.
 * Avoids CORS issues and avoids hidden DOM window AbortController incompatibilities.
 */
export const zoteroHttpRequester: HttpRequester = async (
  options: HttpRequestOptions,
): Promise<HttpResponse> => {
  try {
    const xhr = await Zotero.HTTP.request(options.method, options.url, {
      headers: options.headers,
      body: options.body,
      timeout: options.timeoutMs,
      responseType: "text",
      successCodes: false,
    });
    return {
      status: Number(xhr.status ?? 0),
      text: typeof xhr.responseText === "string" ? xhr.responseText : String(xhr.response ?? ""),
    };
  } catch (err: any) {
    if (err && typeof err.status === "number") {
      return {
        status: err.status,
        text: err.xmlhttp?.responseText ?? err.message ?? String(err),
      };
    }
    throw new Error(err?.message || `Network error calling ${options.url}`);
  }
};
