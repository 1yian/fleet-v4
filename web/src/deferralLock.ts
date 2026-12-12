import { createContext } from "react";

export const DeferringCards = createContext<ReadonlySet<string>>(new Set());
