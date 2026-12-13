# Stable and dynamic provider return shapes (TypeScript)

All provider calls return promises. Fields ending in `?` are optional; `unknown` marks provider data whose nested schema is not stable at this surface.

| Call | Resolves to |
|------|-------------|
| `memory.recall(args?)` | `{total,hits:MemoryRecallHit[],next:{ref:"memory.recall",args}\|null,coverage:MemoryCoverage,error?}` |
| `memory.expand(args)` | `{session?,sourceHash?,branches?,lineageFingerprint?,entryCount?,entries:ExpandedSessionEntry[],next?:{ref:"memory.expand",args}\|null,error?}` |
| `memory.outline(args)` | `{session?,sourceHash?,branches?,lineageFingerprint?,entryCount?,total?,truncated?,coverage?,entries,error?}`; bounded ordered entry previews |
| `memory.walk(args, visitor)` (TypeScript guest only) | `{visited,stopped,error?}`; guest-local paging and full-entry reassembly over `memory.expand` |
| `memory.sessions(args?)` | `{scope?,branches?,sessions?:SessionInfo[],error?}`; slice `result.sessions ?? []`, not the wrapper |
| `memory.observe(args)` / `memory.observations(args?)` | Persists or lists cross-session structured observations / corrections |
| `state.transition(args)` | `{event:FabricMeshEvent,head:unknown}` |
| `state.get()` | `{head,goal,complexity,certification,recentLabels:string[]}` |
| `state.history(args?)` | `{transitions:unknown[],labels:string[],certifications:unknown[]}` |
| `state.complexity(args?)` | `{files:ComplexityFile[],netDelta:number}` |
| `state.verify(args?)` | `{certified,violated,certificationStatus,results,failures,certificate?,reportingError?,evidenceDigest,resultDigest,binding?,observed?,requestedBy}`; `args.binding` (`{commit?,specDigest?,...}`) binds the certificate, and a commit that differs from git HEAD fails closed |
| `state.goal(args)` | mesh state entry `{key,value,version,updatedAt,updatedBy}` |
| `state.checkGoal(args?)` | `{passed:boolean,output:string,exitCode:number\|null,error?}` |
| `schema.status()` | `{mode,certificateTtlMs,maxFiles,maxBytes,trustedCommands,generation,lastOutcome,hypotheses}` |
| `schema.hypothesize(args)` | `{hypothesisId,status,state,fingerprint,generation}` |
| `schema.verify(args)` | `{verified,hypothesisId,certificate?,issuedAt?,expiresAt?,reason?,results}` |
| `schema.commit(args)` | `{outcome,transactionId,generation?,paths?,postconditions?,complexityReductionCertified?,stateTransition?,error?,rollbackError?}` |
| `schema.abort(args)` | `{aborted:true,hypothesisId}` |
| `components.list()` | `{definitions,components,configuration:{sources,warnings,sessionOverrides,removalPolicy,error?}}`; ignored trust layers and live-reconcile failures are explicit |
| `components.describe({component})` | Definition metadata, optional `configSchema`, and instances; works before activation |
| `components.plan({scope?,entries?,remove?,reset?})` | `{revision,request,changes,warnings,sources}`; validates without activation or writes |
| `components.apply({...plan.request,expectedRevision:plan.revision})` | Applies immediately; session scope by default, persistence only with explicit global/project scope; unrestricted host callers only |
| `components.reconcile()` | Re-reads trusted component config without host reload; session overrides remain |
| `components.status({id})` | `FabricComponentInfo` with state, requirements, provisions, targetDigest?, error?, cleanupErrors? |
| `components.graph()` | `{components:FabricComponentInfo[],edges:Array<{from,to,ref}>,cycles:string[][]}` |
| `components.reload({id?}?)` | `{components:FabricComponentInfo[]}`; rolls back activation failure when cleanup succeeds |
| `compact.request(args?)` | `{requested:true,intent:{reason?,instructions?,preserve?,seed?,requestedBy,requestedAt},claim?,result?}`; `seed` is queued after the commit as a labelled Fabric message that starts a turn; under a compaction owner `claim`, an undeclared field fails |
| `compact.status()` | `{pending?:CompactIntent,last?:{at,requestedBy,status,summary?,tokensBefore?,estimatedTokensAfter?,error?,seeded?},lastAuto?:{at,trigger,committed},owner,outputReserveTokens,claim?:{name,version,branchSummary,actions},ownerStatus?}` |
| `compact.pressure()` | `{tokens,contextWindow,fraction,headroomTokens,band:"ok"\|"warn"\|"urgent"\|"unknown",outputReserveTokens,thresholdFraction?,thresholdTokens?,owner,claim?,ownerPressure?:{stage,thresholds?}}`; read-only |
| `compact.carry({items?,add?,remove?,clear?}?)` | `{items,claim?}`; no args reads; persistent focus rendered in every Fabric summary until cleared (≤16 items); under a `claim` the owner keeps the list |
| `compact.fold({start?,end?,summary?,restore?,clear?}?)` | `{folds,fold?,restored?,cleared?}`; reversible `<acp>mNNNNN-mMMMMM</acp>` message-range fold ledger; no args lists |
| `compact.cancel()` | `{cancelled:true,claim?,fabricIntentCleared?,ownerCancelled?,result?}`; under a `claim`, says whether Fabric's own pending request, the owner's, or both were cancelled |
| `cache.status({target?}?)` | Local session cache observations, live leases, capability/cleanup diagnostics; observations do not prove residency |
| `cache.hold({target?,durationMs,maxRefreshes?,maxCostUsd?})` | `{status:"held",id,scope,sessionId,model,expiresAt}` or an unsupported/unavailable result with a reason; paid native opt-in, no fallback; cost/count bounds currently unsupported |
| `cache.release({id})` | `{released,cleanupError}`; session-owned holds only; expiry/cleanup is not a refund |
| `thinking.status()` | `{level,available,bounds:{min,max},baseline,override?:{level,scope,remainingTurns?,reason?,setAt}}` |
| `thinking.set({level,scope?,turns?,reason?})` | status plus `clamped:true,requested` when clamped; `scope` `"turn"` (default, reverts at agent_end) / `"turns"` (needs `turns` 1–20) / `"session"` |
| `thinking.reset()` | status after restoring the baseline level |
| `decisions.raise({title,kind?,body?,options?,input?,holder?,timeoutMs?\|deadline?,onExpire?,defaultOptionId?,escalation?})` | `{id}`; durable pending approval/question/escalation in the mesh; `holder` `"user"` (default, humans only) / `"root"` / `"supervisor:<id>"`; `onExpire:"escalate"` with `escalation:{chain?,hopTimeoutMs?,onFinal?}` moves it up the chain (default supervisor→root→user) per expired hop |
| `decisions.wait({id,timeoutMs?})` | the record once answered/expired/cancelled (still `open` on timeout): `{status,answer?:{optionId?,text?,answeredBy,via,at},...}`; the program deadline pauses while it waits; with no `timeoutMs` and no decision deadline it returns the still-open record after `executor.maxTimeoutMs` |
| `decisions.list({status?,holder?,limit?}?)` | records newest first; read-only |
| `decisions.answer({id,optionId?,text?})` / `decisions.escalate({id,reason?})` / `decisions.cancel({id})` | the updated record; refused for `"user"` holders, other participants' holds, and decisions raised in the same call; `escalate` hands it to the next chain holder now |
| `programs.save({name,code?,kind?,kernel?,jevProgram?,description?,inputSchema?,scope?})` | `{ref:"name@digest12",digest}`; always a candidate; identical content returns the same ref |
| `programs.list({name?,status?,scope?}?)` / `programs.get({ref})` | summaries `{ref,name,digest,kind,kernel?,status,createdAt,...}` / the full record; read-only (`get` falls back from project to global store) |
| `programs.run({ref,input?,requirePromoted?})` | the program's return value; runs nested with this program's capabilities and approvals; `input` is its `input` global |
| `jev.evaluate(args)` | `{model,answers,usage:{input_tokens,output_tokens}}`; typed Choice/Noul/Score answers, not generated text |
| `jev.run({program,input})` | terminal `FabricJevRun`: `{id,state,result?,error?,evaluations,toolCalls,usage,events,nextSequence,logs,...}` |
| `jev.spawn({program,input,observe?})` | `FabricJevRun` initially `running`; session-owned, not restart-durable |
| `jev.status(args?)` | without id: `{credentials:{configured,source,verified},model,runs}`; `{id,after?}`: run envelope with bounded events after sequence |
| `jev.wait({id})` | terminal run envelope; cancelling the wait does not stop the run |
| `jev.join({id})` | alias for `jev.wait`, with the same arguments, result, and cancellation behavior |
| `jev.advise({id,eventId,message})` | `{delivered,reason?}`; current observed event only; explicit delivery, agent approvals, freshness and feedback gates apply |
| `jev.stop({id})` | terminal run envelope after cancellation/cleanup; no rollback of already-issued effects |

## Notes and dynamic provider return shapes

- `decisions.*` waits on a human or holder without blocking a UI; a person answers with `/fabric decisions` or `pi-fabric decisions answer`. Never try to answer your own approval. See [durable decisions](../../../../docs/decisions.md).
- `programs.*` stores reusable programs by content digest; a ref is `name` (latest promoted, else latest candidate), `name@<digest prefix ≥12>`, or a full digest. Only the user promotes or retires (`/fabric programs`). See [saved programs](../../../../docs/programs.md).
- `thinking.set` changes Main's reasoning effort for a bounded scope, clamped into `thinking.bounds` and the model's levels; it never fights a level the user changed meanwhile. See [thinking control](../../../../docs/thinking.md).
- `cache` targets the local Pi session (`self`); `main` is accepted only in root runtimes. Holds require a compatible native scoped-warming API, are bounded to 1–1800 seconds, and never change native settings. Current stock SDKs return unsupported. Never simulate warming with prompts. See [prompt-cache contracts](../../../../docs/prompt-cache.md).
- `memory.recall` multi-term literal queries default to ranked `queryMatch: "any"` so wording differences do not hide evidence; use `"all"` to require every canonical term in one indexed entry, and `queryMode: "phrase"` when adjacency matters. Structural filters (`ref`, `provider`, `action`, `outcome`) use exact persisted trace fields. Follow every hit with `await tools.call(hit.follow)` and paginate with `await tools.call(result.next)` when `next !== null`. Do not locate or parse Pi session JSONL yourself.
- `memory.expand(args)` requires `session` plus a selector (`indices`, `entryIds`, `operationAddresses`, `entryRange:{first,last}`). `memory.walk(args, visitor)` (TypeScript guest only) pages through all expanded entries and stops early on `false`. `SessionInfo` is `{id,file,cwd,mtime,entryCount,tier:"hot"|"cold",branches,lineageFingerprint}`. Memory failures return `{...,error:{code,message,...}}`; check `error` before reading optional success fields.
- Stable-provider arguments normalize known aliases and casing/singular variants cleanly while failing closed on unknown keys with the offending path named.
- `mcp.<sanitized_server>.<sanitized_tool>(args)` resolves to `{text:string,content:unknown[],structuredContent:unknown}` or server-defined payloads. Offline cached search uses `mcp.$search({query,server?,limit?})` and compact inventory uses `mcp.$servers({includeTools?,query?})`. See `<skill-dir>/references/mcp.md`.
- `extensions.<tool>(args)` in full code mode resolves to `{content:Array<{type,text?,...}>,text:string,details?,isError:boolean,terminate?,source:{path,source,scope,origin,baseDir?}}`. Discover dynamically with `await tools.search("fovea_focus")` then invoke via `tools.call({ ref, args })`.

```ts
// Inspect an unfamiliar dynamic action schema before invoking it.
const [match] = await tools.search({ query: "list_issues", limit: 1 });
const spec = match ? await tools.describe({ ref: match.ref }) : null;
return spec?.inputSchema ?? null;
```
