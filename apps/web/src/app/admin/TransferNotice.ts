import { createContext } from "react";

export const TransferNotice = createContext<{
  message: string;
  show: (message: string) => void;
} | null>(null);
