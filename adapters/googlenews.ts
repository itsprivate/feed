import RSS from "./rss.ts";
import { request, sha1 } from "../util.ts";
import { isGoogleNewsUrl } from "../sources/resolve-googlenews-url.ts";

export default class googlenews extends RSS {
  private id: string = super.getId();
  private url: string = super.getUrl();

  override getId(): string {
    if (this.originalItem._id) {
      return this.originalItem._id;
    }
    return this.id;
  }

  override getUrl(): string {
    if (this.originalItem._url) {
      return this.originalItem._url;
    }
    return this.url;
  }

  override getRawUrl(): string | undefined {
    return super.getUrl() || undefined;
  }

  override getHostname(): string {
    const currentUrl = this.getUrl();
    if (currentUrl && !isGoogleNewsUrl(currentUrl)) {
      try {
        return new URL(currentUrl).hostname;
      } catch {
        // fall through
      }
    }
    const sourceUrl = this.originalItem.source?.url;
    if (sourceUrl) {
      try {
        return new URL(sourceUrl).hostname;
      } catch {
        // fall through
      }
    }
    return super.getHostname();
  }

  override getTags(): string[] {
    const titleSuffix = this.getTitleSuffix();
    if (titleSuffix.length > 0) {
      if (titleSuffix.startsWith(" - ")) {
        return [titleSuffix.slice(3)];
      }
    }

    return [];
  }

  override getImage() {
    return null;
  }

  override getTitleSuffix(): string {
    const title = super.getTitle();
    const latestIndex = title.lastIndexOf(" - ");
    const titleLength = title.length;
    let source = "";
    if (latestIndex > 0 && latestIndex > titleLength - 30) {
      source = title.slice(latestIndex + 3);
    }
    if (source.length > 0) {
      return ` - ${source}`;
    } else {
      return "";
    }
  }

  override getTitle(): string {
    const titleSuffix = this.getTitleSuffix();
    if (titleSuffix.length > 0) {
      return super.getTitle().slice(0, -titleSuffix.length);
    }
    return super.getTitle();
  }

  override getRawItem() {
    const originItem = super.getRawItem();
    originItem._id = this.getId();
    originItem._url = this.getUrl();
    return originItem;
  }

  async setResolvedUrl(resolvedUrl: string): Promise<void> {
    this.url = resolvedUrl;
    this.originalItem._url = resolvedUrl;
    this.id = await sha1(resolvedUrl);
    this.originalItem._id = this.id;
  }

  override async init(): Promise<void> {
    await super.init();
    // check if already init
    if (this.originalItem._id && this.originalItem._url) {
      this.id = this.originalItem._id;
      this.url = this.originalItem._url;
      return;
    }

    this.url = this.originalItem._url || super.getUrl();
    this.id = await sha1(this.url);
  }
}

async function getGoogleNewsRedirectUrl(url: string): Promise<string> {
  // Opening <a href="
  const response = await request(url);
  const body = await response.text();
  // get text between Opening <a href=" and Closing "
  const realUrl = getGoogleNewsRedirectUrlByBody(body);
  if (realUrl) {
    return realUrl;
  } else {
    return url;
    // throw new Error("Can't get redirect url from google news");
  }
}

export function getGoogleNewsRedirectUrlByBody(body: string): string | null {
  // Opening <a href=""

  const regex = /Opening <a href="(.+?)"/;
  const match = regex.exec(body);
  if (match) {
    return match[1];
  } else {
    return null;
  }
}
