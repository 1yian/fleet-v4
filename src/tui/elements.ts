import { TextTableRenderable, type TextTableOptions } from "@opentui/core";
import { extend } from "@opentui/react";
import type { JSX } from "@opentui/react/jsx-runtime";
import { createElement } from "react";

function element<K extends "box" | "code" | "diff" | "image" | "video" | "input" | "markdown" | "scrollbox" | "span" | "text" | "textarea">(tag: K) {
  return (props: JSX.IntrinsicElements[K]) => createElement<JSX.IntrinsicElements[K]>(tag, props);
}

export const Box = element("box");
export const Code = element("code");
export const Diff = element("diff");
export const Image = element("image");
export const Video = element("video");
export const Input = element("input");
export const Markdown = element("markdown");
export const ScrollBox = element("scrollbox");
export const Span = element("span");
export const Text = element("text");
export const TextArea = element("textarea");

extend({ "text-table": TextTableRenderable });
export const TextTable = (props: TextTableOptions) => createElement<TextTableOptions>("text-table", props);
