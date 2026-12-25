// The HTTP calls of the deploy targets. An error names the call, never a part of the answer.

export class TargetError extends Error {
  override name = 'TargetError'
}

/** The JSON of an answer. An empty answer gives `undefined`. */
export async function readJson(response: Response, what: string): Promise<unknown> {
  const text = await response.text()
  try {
    return text ? JSON.parse(text) : undefined
  } catch {
    // The error of the parser shows a part of the text, and some answers hold values.
    throw new TargetError(`${what}: the API gave an answer that is not JSON`)
  }
}

/** Calls a target API, and gives the JSON of the answer. `what` names the call in an error. */
export async function call(
  http: typeof fetch,
  url: string,
  init: RequestInit & { what: string },
): Promise<unknown> {
  const response = await http(url, init)
  if (!response.ok) throw new TargetError(`${init.what}: the API answered ${response.status}`)
  return readJson(response, init.what)
}
