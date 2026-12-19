---
name: tune-models
description: Pick the orchestrator and delegate models from several leaderboards, for open weights or any model.
disable-model-invocation: true
---

# Tune models

Pick one model per role, then write the picks into settings. Leaderboards disagree, so every pick rests on at least two of them.

## Roles

| Role         | Price tier  | What the work needs                                                                                                                           | Evidence that measures it                                            |
| ------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| explorer     | cheapest    | cheap, fast, reliable tool calls at high volume                                                                                               | price, tokens per second, LiveBench Coding and cost per success      |
| worker       | cheap       | edits, test and debug loops in a repo                                                                                                         | aicodingdaily, SWE-Bench Pro, Terminal-Bench, LiveBench Coding       |
| researcher   | mid         | judging sources, web search and fetch, cited claims                                                                                           | LiveBench Research and Browser Use, BrowseComp                       |
| reviewer     | mid         | finds bugs a diff introduced                                                                                                                  | aicodingdaily bug-finding, LiveBench Reasoning                       |
| orchestrator | any         | long context, plans with checked facts, briefs that stand alone, integrating reports                                                          | arena Agent Arena Index and Instruction Following, LiveBench Agentic |
| custom agent | by its work | whatever its description names; cheap when the orchestrator can check the result against files or tests, mid or any when it rests on judgment | the board that measures that work, or unmeasured                     |

No leaderboard runs a model as an orchestrator or a planner. Read the [orchestration papers](#orchestration-papers) for the closest proxy.

## Sources

| Source                                                      | Use it for                                                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| https://arena.ai/leaderboard                                | crowd preference by category, WebDev, and the Agent Arena Index scored on real agent sessions   |
| https://livebench.ai/                                       | hidden-test agentic tasks with cost per success; most categories have no LLM judge              |
| https://aicodingdaily.com/leaderboard                       | real-repo coding tasks with hidden tests, per-prompt cost and a bug-finding score               |
| https://www.tbench.ai/                                      | Terminal-Bench, terminal work per model and agent pair                                          |
| https://opencode.ai/data                                    | real-session share, latency and cost per session                                                |
| https://benchlm.ai                                          | index over many benchmarks with a proof label per row; `best/open-source` is its open-only view |
| https://benchleader.com/benchmarks/eqbench_creative_writing | creative writing ranked by a pairwise LLM judge; short pieces only                              |

## Process

1. **Read the current setup.** Take the session model, `delegate.models` and every agent's `model` from `~/.pi/agent/settings.json` and the agent files. Done when every alias in use is listed with the `provider/model` it resolves to.

2. **Settle the profile.** Take open-weight only or closed allowed from the request, and ask once when the request leaves it open. A request can move a role's price tier. Done when the profile is written down.

3. **Research.** Delegate one researcher per two sources, all in one message. Brief each with the roles table, its two sources, [Reading leaderboards](#reading-leaderboards) and the candidate list: the configured models plus the top ten overall on each of its sources. Ask for the top three candidates per role with their values and the page date. Done when every role has evidence from at least two researchers or is marked unmeasured.

4. **Pick.** Inside each role's price tier, rank its candidates by the role's evidence and take the cheapest that two sources place in the top three. Done when every pick cites its evidence and, when sources disagree, names the disagreeing source.

5. **Propose.** Show one table with role, current model, pick, evidence and expected cost change. Under it show the `delegate.models` block and the orchestrator's `defaultModel`, with ids copied from `~/.pi/agent/models-store.json`. Done when the user has confirmed the table and the `delegate.models` block.

6. **Apply.** Write the confirmed block into `~/.pi/agent/settings.json`, keeping a value for every alias the agent files name. Done when each value names a model `models-store.json` lists, since an unknown alias or model falls back to the session model with a warning.

## Reading leaderboards

- **A missing model is unmeasured.** A model can be absent because it is newer than the board or because its benchmark record is empty, so read that as no evidence either way.
- **Scores on one page can come from different benchmark versions and harnesses.** Compare numbers inside one table, and name the benchmark version with each value.
- **"On the frontier" tables list a cost-efficient subset, not a rank order.** Take ranks from the full table or the model's own page.
- **Lab-reported numbers are the vendor's own.** On benchlm, prefer rows labelled benchmark-run or independent.
- **Crowd votes measure preference in short chats.** Take prose and coding-question evidence from them, and tool-use evidence from LiveBench, aicodingdaily or Terminal-Bench.
- **A short-piece writing score is a proxy for a novel or a setting bible.** Say that no board measures long-form lore, and let the user's own samples decide between the top two.
- **Open and closed flags disagree between sites.** Check the vendor's download page before calling a model open-weight.
- **The thinking level makes a separate entry.** Arena lists High, xHigh and Max as different models, so carry the level into the pick as its `:<thinking>` suffix.

## Orchestration papers

Each ranks models one or two generations old, so read them for a family's trend:

- ClawArena-Team, managing subagents: https://github.com/aiming-lab/ClawArena
- PerspectiveGap, writing orchestration prompts: https://arxiv.org/html/2606.08878
- MS-Eval, choosing when to delegate: https://arxiv.org/html/2610.22869
