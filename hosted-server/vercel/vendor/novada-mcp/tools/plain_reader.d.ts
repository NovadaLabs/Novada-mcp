import type { ExtractParams, CrawlParams, MapParams } from "./types.js";
import type { AccountParams } from "./account.js";
export declare function plainExtract(params: ExtractParams): Promise<string>;
export declare function plainCrawl(params: CrawlParams): Promise<string>;
export declare function plainMap(params: MapParams): Promise<string>;
export declare function plainAccount(params: AccountParams, apiKey?: string): Promise<string>;
//# sourceMappingURL=plain_reader.d.ts.map