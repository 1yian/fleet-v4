import createAsyncHighlighter from "react-syntax-highlighter/dist/esm/async-syntax-highlighter.js";

export const Prism = createAsyncHighlighter({
  loader: () => import("refractor/all").then(({ refractor }) => refractor).catch(() => null),
  noAsyncLoadingLanguages: true,
});
