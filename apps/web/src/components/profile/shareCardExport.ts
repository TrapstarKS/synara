import { toBlob } from "html-to-image";
import { readNativeApi } from "~/nativeApi";

export { downloadBlob } from "~/lib/browserDownload";
export { copyImageToClipboard } from "~/lib/desktopClipboard";

const SHARE_BRAND_HANDLE = "@trySynara";
export const SHARE_TWEET_TEXT = `Just checking my ${SHARE_BRAND_HANDLE} dev stats. Absolute masterpiece of an IDE.`;
const SHARE_URL = "https://trysynara.com";

export type ShareTarget = "x" | "linkedin" | "reddit";

export function shareLinkUrl(publicProfileUrl: string | null): string {
  return publicProfileUrl ?? SHARE_URL;
}

export async function renderNodeToPngBlob(
  node: HTMLElement,
  size?: { width: number; height: number },
): Promise<Blob | null> {
  try {
    return await toBlob(node, {
      pixelRatio: 2,
      cacheBust: true,
      backgroundColor: "#ffffff",
      ...(size ? { width: size.width, height: size.height } : {}),
    });
  } catch {
    return null;
  }
}

// Opens an external URL via the desktop shell when available, else a new browser tab.
export function openExternalUrl(url: string): void {
  const api = readNativeApi();
  if (api?.shell?.openExternal) {
    void api.shell.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function shareIntentUrl(target: ShareTarget, linkUrl: string = SHARE_URL): string {
  switch (target) {
    case "x":
      return `https://x.com/intent/tweet?text=${encodeURIComponent(
        linkUrl === SHARE_URL ? SHARE_TWEET_TEXT : `${SHARE_TWEET_TEXT} ${linkUrl}`,
      )}`;
    case "linkedin":
      return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(linkUrl)}`;
    case "reddit":
      return `https://www.reddit.com/submit?url=${encodeURIComponent(
        linkUrl,
      )}&title=${encodeURIComponent("My Synara dev stats")}`;
  }
}
