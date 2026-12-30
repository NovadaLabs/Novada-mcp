export interface AiMonitorParams {
    brand: string;
    models?: string[];
    topics?: string[];
}
/** Whether `result` is a novada_ai_monitor result in which every search failed. */
export declare function aiMonitorAllSearchesFailed(result: string): boolean;
export declare function novadaAiMonitor(params: AiMonitorParams, apiKey: string): Promise<string>;
//# sourceMappingURL=ai_monitor.d.ts.map