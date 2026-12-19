export function parseLaunchArguments(arguments_: string[]): { targetIp: string; reinstall: boolean; personal: boolean };
export function sdbCandidates(options?: {
  environment?: Record<string, string | undefined>;
  home?: string;
  platform?: NodeJS.Platform;
}): string[];
export function installFailure(result: { status: number | null; output: string }): { code: number | undefined } | undefined;
export function installFailureAdvice(failure: { code: number | undefined }): string;
