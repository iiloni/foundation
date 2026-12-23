// Each app owns its release.ts. This gives changelog.ts the parts it imports, for typechecking.
export declare function parseReleaseTag(input: unknown): {
  version: string;
  channel: 'stable' | 'preview';
  parts: bigint[];
};
export declare function compareReleaseTags(left: string, right: string): number;
export declare function releaseTags(input: unknown): string[];
