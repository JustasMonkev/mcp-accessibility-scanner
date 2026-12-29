/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import type { BrowserContextFactory } from '@/browser/browserContextFactory';

export function trackBrowserVersion(factory: BrowserContextFactory): () => string | undefined {
  const createContext = factory.createContext.bind(factory);
  let browserVersion: string | undefined;
  factory.createContext = async (...args) => {
    const handle = await createContext(...args);
    browserVersion = handle.browserContext.browser()?.version();
    return handle;
  };
  return () => browserVersion;
}
