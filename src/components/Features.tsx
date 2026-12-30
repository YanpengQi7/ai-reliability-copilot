"use client";

import { createContext, useContext } from "react";

/** What this deployment can do, so that pages do not offer what would only end in an error. */
export type Features = { savedData: boolean; screenshots: boolean };

const FeaturesContext = createContext<Features>({ savedData: true, screenshots: true });

export function FeaturesProvider({ features, children }: { features: Features; children: React.ReactNode }) {
  return <FeaturesContext.Provider value={features}>{children}</FeaturesContext.Provider>;
}

export const useFeatures = () => useContext(FeaturesContext);
