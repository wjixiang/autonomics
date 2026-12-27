declare module "citeproc" {
  const CSL: {
    Engine: new (
      sys: {
        retrieveLocale: (language: string) => string;
        retrieveItem: (id: string) => unknown;
      },
      style: string,
      locale?: string,
      forceLocale?: boolean,
    ) => {
      setOutputFormat: (format: string) => void;
      updateItems: (ids: string[]) => void;
      rebuildProcessorState: (
        clusters: unknown[],
        mode: string,
        uncited: string[],
      ) => [string, number, string][];
      makeCitationCluster: (items: { id: string }[]) => string;
      makeBibliography: () => [Record<string, unknown>, string[]] | false;
    };
  };
  export default CSL;
}
declare module "@citation-js/core" {
  export class Cite {
    constructor(input: unknown, options?: { forceType: string });
    data: Record<string, unknown>[];
    format(type: string): string;
  }
  export const plugins: {
    input: {
      chainLink: (
        text: string,
        type: string,
      ) => Array<{ label: string; properties: Record<string, unknown> }>;
    };
  };
}
declare module "@citation-js/plugin-bibtex";
