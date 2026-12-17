import createAsyncHighlighter from "react-syntax-highlighter/dist/esm/async-syntax-highlighter.js";
import supportedLanguages from "react-syntax-highlighter/dist/esm/languages/prism/supported-languages.js";

export const Prism = createAsyncHighlighter({
  loader: () => import("refractor/all").then(({ refractor }) => refractor).catch(() => null),
  noAsyncLoadingLanguages: true,
  supportedLanguages,
});
