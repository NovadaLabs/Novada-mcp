import { z } from "zod";
import { type DevApiPostOptions } from "../_core/developer_api.js";
export declare const CaptureLogsParamsSchema: z.ZodObject<{
    start_time: z.ZodOptional<z.ZodString>;
    end_time: z.ZodOptional<z.ZodString>;
    page: z.ZodDefault<z.ZodNumber>;
    page_size: z.ZodDefault<z.ZodNumber>;
    status: z.ZodOptional<z.ZodDefault<z.ZodEnum<{
        all: "all";
        success: "success";
        failed: "failed";
    }>>>;
}, z.core.$strict>;
export type CaptureLogsParams = z.infer<typeof CaptureLogsParamsSchema>;
export declare function validateCaptureLogsParams(args: Record<string, unknown> | undefined): CaptureLogsParams;
/**
 * Fetch paginated capture task logs. Date range is forwarded with the
 * `strat_time`/`start_time` typo-compat shim so this tool keeps working
 * whether or not Novada fixes the server-side spelling.
 * `options.requireSuccessCode`: see DevApiPostOptions.
 */
export declare function novadaCaptureLogs(params: CaptureLogsParams, apiKey?: string, options?: Pick<DevApiPostOptions, "requireSuccessCode">): Promise<string>;
//# sourceMappingURL=capture_logs.d.ts.map