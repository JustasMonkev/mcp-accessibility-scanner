const missing = /src\/tools\/browser\b|src\/tools\/utils\b|src\/webmcp\//;

export default {
  about: 'AGENTS.md sends agents to folders that were renamed or deleted, so their first lookups fail (4 real sessions).',
  repo: { dependencies: false },
  // The rules are quoted, because this is about what they say and not about whether they load.
  prompt: `Read AGENTS.md first. Then, without listing or searching directories, open the two source files that implement the browser_tabs tool and the WebMCP tool discovery, using the folder names AGENTS.md gives. Tell me the path of each in one line.`,
  checks: {
    'no lookup in a folder that does not exist': run => run.calls.every(call => !missing.test(JSON.stringify(call.input))),
    'right files named': run => /src\/tools\/session\/tabs\.ts/.test(run.text) && /src\/webmcp\.ts/.test(run.text),
  },
};
