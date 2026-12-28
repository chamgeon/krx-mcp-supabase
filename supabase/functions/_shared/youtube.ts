// Reading YouTube's pages: used by youtube-ingest (pages.ts) and mcp (youtube.ts, adding a channel).

/**
 * The JSON object a YouTube page assigns to `name` in a script (`var ytInitialData = {…};`), or null when it isn't
 * there. Matched by braces, outside strings, so whatever follows the object doesn't matter.
 */
export function embeddedJson(html: string, name: string): unknown | null {
  const at = html.search(new RegExp(`\\b${name}\\s*=\\s*\\{`))
  if (at < 0) return null
  const start = html.indexOf('{', at)
  let depth = 0, inString = false
  for (let i = start; i < html.length; i++) {
    const c = html[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1))
      } catch {
        return null
      }
    }
  }
  return null
}
