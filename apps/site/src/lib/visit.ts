/** A page as it was built, so nothing the reader chose or searched for can be in it. */
export interface CountedPage { website: string; hostname: string; url: string; title: string }

interface Reader { hostname: string; referrer: string; language: string; screen: { width: number; height: number };
  webdriver?: boolean; doNotTrack?: string | null; globalPrivacyControl?: boolean }

/** What one visit sends, or nothing on other hosts, in automated browsers and for readers who ask not to be tracked. */
export function visitOf(page: CountedPage, reader: Reader) {
  if (reader.hostname !== page.hostname || reader.webdriver) return;
  if (reader.doNotTrack === "1" || reader.globalPrivacyControl) return;
  const from = URL.canParse(reader.referrer) ? new URL(reader.referrer) : undefined;
  return {
    type: "event",
    payload: {
      ...page,
      language: reader.language,
      screen: `${reader.screen.width}x${reader.screen.height}`,
      // Only the other site's name, never its page.
      ...(from && from.hostname !== page.hostname && /^https?:$/.test(from.protocol) && { referrer: `${from.origin}/` }),
    },
  };
}
