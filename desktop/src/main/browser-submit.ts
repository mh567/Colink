import { request as requestHTTP } from "node:http";
import { request as requestHTTPS } from "node:https";

export interface BrowserSubmission {
  url: string;
  method: "GET" | "POST";
  body: string;
  cookies: { name: string; value: string }[];
}

export function sendBrowserSubmission(
  submission: BrowserSubmission,
  destination: { action_url: string; method: string },
  page: string,
): Promise<boolean> {
  const url = new URL(submission.url);
  const expected = new URL(destination.action_url);
  const source = new URL(page);
  const { method, body } = submission;
  if (
    url.origin !== source.origin ||
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    url.username ||
    url.password ||
    url.hash ||
    method !== destination.method.toUpperCase() ||
    (method !== "GET" && method !== "POST") ||
    (method === "GET" && body)
  )
    throw new Error("BROWSER_FORM_STALE");
  const cookies = submission.cookies
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
  const send = url.protocol === "https:" ? requestHTTPS : requestHTTP;
  return new Promise((resolve) => {
    const request = send(
      url,
      {
        method,
        agent: false,
        signal: AbortSignal.timeout(15_000),
        headers: {
          ...(cookies ? { Cookie: cookies } : {}),
          ...(method === "POST"
            ? {
                "Content-Type": "application/x-www-form-urlencoded",
                "Content-Length": Buffer.byteLength(body),
                Origin: source.origin,
              }
            : {}),
        },
      },
      (response) => {
        response.resume();
        response.once("error", () => resolve(false));
        response.once("end", () =>
          resolve(
            response.statusCode !== undefined &&
              response.statusCode >= 200 &&
              response.statusCode < 300,
          ),
        );
      },
    );
    request.once("error", () => resolve(false));
    request.end(body || undefined);
  });
}
