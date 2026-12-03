# LaminarDB 0.45 console contract

This is the implementation contract used by this console. It is deliberately pinned to an engine commit: the `0.45.1` workspace version is not, by itself, a sufficiently precise compatibility boundary while `main` continues to change.

## Review identity

| Item | Value | Evidence |
| --- | --- | --- |
| Engine repository | `laminardb/laminardb` | `main` head on the review date |
| Engine commit | `37dec28ffce997b159000a8aaf0a684251cf78a1` | `main` head reviewed and used by console fixtures |
| Previous review commit | `bd8f85e82ac3c23a5c3f4acc3500e20e79e15a56` (0.32.0) | Diff base for this review |
| Workspace version | `0.45.1` | [`[workspace.package].version`][root-cargo] |
| Review date | 2026-12-02 | This review |
| Console base | `151cb7b` (`main`) | Branch point for `feature/console-v0.45` |

The `bd8f85e8 → 37dec28f` delta spans releases 0.33.0, 0.40.2 and 0.45.1 (tag `v0.45.0` points at `5a858d32`; the changelog records that its release did not complete, but the `laminardb/laminardb-server:0.45.0` image exists and carries that revision). `5a858d32 → 37dec28f` is one commit: a coordinated-recovery hand-off fix and the 0.45.1 version bump, with no HTTP, WebSocket or metric change, so the console accepts servers reporting `0.45.0` or `0.45.1`. The delta was reviewed through the router and every changed handler, the Rust wire types they serialize, topology/cluster/subscription tests, connector registrations and admission, SQL read paths, server configuration, metric registrations, and then supporting prose (`CHANGELOG.md`, the server/connectors READMEs, `docs/SQL_REFERENCE.md`, `docs/DELIVERY_GUARANTEES.md`, and the RabbitMQ, IBM MQ, FIX and FpML guides).

## Compatibility summary

The console supports the HTTP and browser WebSocket surface at the exact commit above. It treats all Rust `u64` values and all exact-integer Arrow JSON fields losslessly, warns when `/health` reports a version other than `0.45.0` or `0.45.1`, and does not infer compatibility from that version check alone.

There is no engine build-SHA field in `HealthResponse`, so a browser cannot prove that a connected `0.45.x` binary is this exact commit. Operators must pin the server artifact outside this protocol. A differently built `0.45.x`, a feature-reduced binary, custom connectors, or a later `main` commit is best-effort and may require a new contract review. Cluster nodes admit only peers of the same version (since 0.40.2), so a cluster upgrades by restarting every node.

### What changed since the 0.32 review

| Area | Engine change | Console treatment |
| --- | --- | --- |
| Topology | Legacy adoption removed: `POST /api/v1/cluster/topology/adopt` and the `legacy_sealed` catalog state are gone; the leader seals the startup catalog directly as topology 1, and a catalog sealed before versioning must be recreated. Migrations now also create and drop materialized views (no `OR REPLACE`, no `CASCADE`, no drop-and-recreate in one migration), with the new `seed_from_upstream_at_cut` initialization and `view_result_v1` state contract. Several DDL statements in one SQL request form one atomic migration. | Adoption panel and types removed; topology 1 shown as the sealed baseline; MV statements accepted by the composer, catalog wizard and drop dialog with the engine's limits checked locally; one receipt per atomic script. |
| Cluster | `GET /api/v1/cluster/vnodes/load` (per-vnode keyed state: answering node's live sample plus every participant's committed frame bytes); internal `POST /api/v1/checkpoint/expedite`; `/ready` and protected routes answer `503 "server is completing coordinated recovery"` during a recovery round while committed reads and subscriptions keep serving. | Topology tab **State across vnodes** panel with skew and hot-key guidance; coordinated-recovery banner; expedite is listed but not called. |
| SQL reads | `SqlRequest` takes `read_level` (`latest`, `committed`, `recent`) and `min_epoch`; committed and recent reads return the observed cut (`epoch`, `checkpoint_id`, `taken_at_ms`). A cluster defaults to `committed` and refuses `latest`. | Worksheet read level and minimum epoch, cut display, `504`/`502` hints. |
| Views | Views can declare `WITH (retention = …, freshness = …)`. A view subscription now opens with the view's rows and then sends changes (changelog views add `__weight`); a cluster serves any view from committed checkpoints with `committed_epoch` and `snapshot` frame metadata; a local view rejects `AS OF EPOCH`. Views and internal planner stages (`<owner>$stage<n>`) appear in the lineage graph. | View retention/freshness in the wizard; worksheet view subscriptions folded by weight in both modes, cluster view frames validated, AS OF disabled for local views; lineage labels views and internal stages. |
| Sources/sinks | New RabbitMQ and IBM MQ sources/sinks, a FIX TagValue source and FpML decoding (all optional build features, off by default); cluster admission for PostgreSQL/MongoDB CDC, Delta change feeds, Iceberg `read.splits`, object-store files with `splits`, NATS `consumer.mode='replay'`, generator `splits`, RabbitMQ/IBM MQ; cluster exactly-once Kafka sinks (`partition.count` + `commit.topic`). The engine generates `docs/DELIVERY_GUARANTEES.md` from its admission code. | Connector notes restate the delivery matrix per option; per-instance RabbitMQ, IBM MQ, FIX and FpML health. |
| Metrics | New view-read (`mv_reads_total`, `mv_committed_staleness_ms`, `mv_freshness_breaches_total`, …), budget (`managed_state_budget_ratio`, `memory_budget_bytes`), vnode-load (`vnode_*`), shuffle-flow, source-admission (`source_queue_messages`, `source_queue_wait_seconds_total`, `intake_paused_seconds_total`) and per-instance connector families. | Checkpoints tab view-read and budget tiles; Connectors tab admission tiles and per-instance tables; metric grouping. |

## HTTP route and middleware matrix

All error responses generated by the HTTP layer are JSON `ErrorBody { error: String }`. Except where noted, protected routes require the configured console token and are rejected by the startup serving gate with `503` before their handler runs.

| Boundary | Method and path | Success contract and important status semantics | Source file and Rust type/function |
| --- | --- | --- | --- |
| Public | `GET /health` | `HealthResponse {status, version, pipeline_state}`. `Stopped` is `503`/`unhealthy`; every other pipeline state is `200`/`healthy`. | [`http/ops.rs::HealthResponse`, `health_check`][ops] |
| Public | `GET /ready` | `200` with `HealthResponse` only for `Running`; otherwise `503 ErrorBody`, including a startup serving rejection and `"server is completing coordinated recovery"` while a cluster recovery round runs. | [`http/ops.rs::readiness_check`][ops], [`AppState::serving_rejection`][http-state] |
| Public | `GET /metrics` | Prometheus text format `0.0.4`; updates uptime at scrape time. | [`http/ops.rs::prometheus_metrics`][ops], [`metrics.rs::render`][server-metrics] |
| Console | `GET /api/v1/sources` | `SourceResponse[]`: `name`, optional `watermark_column`. | [`http/catalog.rs::SourceResponse`, `list_sources`][catalog-http] |
| Console | `GET /api/v1/sinks` | `SinkResponse[]`: `name`. | [`http/catalog.rs::SinkResponse`, `list_sinks`][catalog-http] |
| Console | `GET /api/v1/streams` | `StreamResponse[]`: `name`, optional defining `sql`. Process-function outputs appear here without `sql`. | [`http/catalog.rs::StreamResponse`, `list_streams`][catalog-http] |
| Console | `GET /api/v1/process-functions` | `ProcessFunctionResponse[]`: `output`, `source`, `function_id`, `pipeline_state_id`, `descriptor_version: u32`, `implementation_digest`, `runtime` (`native_rust`, `remote_rust`, `remote_python`). Read-only; bindings come from `[[process_function]]` at startup. | [`http/process_functions.rs`][process-functions-http] |
| Console | `GET /api/v1/streams/{name}` | One `StreamResponse`; `404 ErrorBody` when absent. | [`http/catalog.rs::get_stream`][catalog-http] |
| Console | `GET /api/v1/mvs` | `MaterializedViewInfo[]`: `name`, `sql`, `state`. A view is also listed by `/api/v1/streams`. | [`http/catalog.rs::list_mvs`][catalog-http], [`handle::MaterializedViewInfo`][handles] |
| Console | `GET /api/v1/connectors` | `ConnectorsResponse {sources, sinks}` of streaming registry `ConnectorInfo` values, now including `schema_capabilities`. It does not enumerate table/lookup-only roles or expose runtime delivery contracts. | [`http/catalog.rs::ConnectorsResponse`, `list_connectors`][catalog-http], [`ConnectorInfo`][connector-config], [`SchemaCapabilities`][schema-resolution] |
| Console | `POST /api/v1/sql` | Body `SqlRequest {sql, read_level?: "latest" \| "committed" \| "recent", min_epoch?: u64}`; returns `SqlResponse`. `min_epoch` with `latest` is `400`. A committed-read deadline or an epoch not yet committed is `504`, a failed recency probe `502`; other SQL/plan/admission errors are `400 ErrorBody`. `SUBSCRIBE` is rejected here. In a Running cluster, topology DDL returns **`202`** with `topology_operation`; topology failures use `{error, code}` with the status mapping in [Cluster topology migrations](#cluster-topology-migrations). | [`http/catalog.rs::SqlRequest`, `SqlResponse`, `execute_sql`][catalog-http], [`LaminarDB::execute`][db-mod] |
| Console | `POST /api/v1/checkpoint` | `CheckpointResponse`. A structured unsuccessful attempt is HTTP `500` with `success=false`; a generic database error is `500 ErrorBody`. Optional internal forwarding header `x-laminar-checkpoint-budget-nanos` is a non-zero `u64`, otherwise `400`. | [`http/checkpoints.rs::CheckpointResponse`, `trigger_checkpoint`][checkpoints-http] |
| Console | `POST /api/v1/checkpoint/expedite` | **New.** Starts the next periodic checkpoint early for a `recent` read waiting on another cluster node; it takes effect on the leader with `[checkpoint] recent_read_interval` set and is ignored elsewhere. Internal to the read path; **not called by the console.** | [`http/checkpoints.rs`][checkpoints-http] |
| Console | `POST /api/v1/reload` | `ReloadResult {success, applied, failed, warnings}`. `200` for success/no change, `207` for partial application, `400` for invalid config, `409` for a concurrent reload. | [`http/ops.rs::handle_reload`][ops], [`reload::ReloadResult`][reload] |
| Console | `GET /api/v1/graph` | `GraphResponse {nodes,edges}`; node types are `Source`, `Stream`, `Sink`. A materialized view is a `Stream` node, and so is an internal planner stage `<owner>$stage<n>` (not a catalog object). | [`http/catalog.rs::GraphResponse`, `NodeResponse`, `EdgeResponse`][catalog-http], [`PipelineNodeType`][handles], [`STAGE_MARKER`, `stage_owner`][core-catalog] |
| Console | `GET /api/v1/cluster` | Only configuration mode `cluster` succeeds: `{mode:"cluster", node_id:String, pipeline_state, subscription_output}`. `subscription_output` is a nullable process-local `ClusterSubscriptionOutputHealth` snapshot with 11 exact `u64` byte/reader/failure totals and no identity labels. Single mode returns `404 ErrorBody`. | [`http/cluster_admin.rs::ClusterStatusResponse`, `SubscriptionOutputHealthResponse`, `cluster_status`][cluster-admin], [`ClusterSubscriptionOutputHealth`][db-metrics] |
| Console | `GET /api/v1/cluster/nodes` | `NodeInfo[]`; `404` without a live cluster component/feature. | [`http/cluster_admin.rs::cluster_nodes`][cluster-admin], [`NodeInfo`][discovery] |
| Console | `GET /api/v1/cluster/vnodes` | Current durable `AssignmentSnapshot`; missing snapshot is `500`, unavailable cluster is `404`. This is not a Raft log or lease-history response. | [`http/cluster_admin.rs::cluster_vnodes`][cluster-admin], [`AssignmentSnapshot`][assignment-snapshot] |
| Console | `GET /api/v1/cluster/vnodes/load` | **New.** `{node_id: u64, live_sample_age_ms: u64 \| null, committed: {checkpoint_id, epoch} \| null, operators: [{operator, vnodes: [{vnode: u32, live: {state_bytes, groups, applied_rows} \| null, committed_frames: [{participant_id, frame_bytes}]}]}]}`. `live` is the answering node's own sample; `committed_frames` come from every participant's manifest at the newest committed checkpoint. `404` outside cluster mode; `500` when the manifest read exceeds 10 s. | [`http/cluster_admin.rs`][cluster-admin], [`vnode_load.rs`][vnode-load] |
| Console | `GET /api/v1/cluster/leader` | `LeaderResponse {leader: NodeInfo|null, is_leader}`; unavailable cluster is `404`. | [`http/cluster_admin.rs::LeaderResponse`, `cluster_leader`][cluster-admin] |
| Console | `GET /api/v1/cluster/checkpoints` | Exact-JSON array containing one current checkpoint-status row in both standalone and cluster modes. It is not history. | [`http/checkpoints.rs::cluster_checkpoints`][checkpoints-http], [`build_show_checkpoint_status`][show-commands] |
| Console | `GET /api/v1/cluster/topology` | `ClusterTopologyStatus {catalog, committed_version, locally_active_version, live_migration, journal}`; `Cache-Control: no-store`. `404` outside cluster mode, `503` serving rejection/other error, `504` read timeout (15 s). | [`http/topology.rs::cluster_topology`][topology-http], [`ClusterTopologyStatus`][db-topology] |
| Console | `POST /api/v1/cluster/topology/validate` | Body `{expected_parent_version, statements}` (deny unknown fields, 512 KiB). `200 ClusterTopologyValidation`; effect-free and certifies only the answering process's local plan. Not forwarded. | [`http/topology.rs::validate_cluster_topology`][topology-http], [`ClusterTopologyValidation`][topology-compatibility] |
| Console | `POST /api/v1/cluster/topology/operations` | Body `ClusterTopologyRequest` (512 KiB). **`202 TopologyAdmissionStatus`**. Followers forward once to the leader. Header `x-laminar-topology-operation-id` on success and error. | [`http/topology_submission.rs::submit_cluster_topology`][topology-submission-http], [`ClusterTopologyRequest`][db-topology-submission] |
| Console | `GET /api/v1/cluster/topology/operations/{operation_id}` | `200 TopologyAdmissionStatus`; unknown identity is `404` `[LDB-6061] … unknown topology operation`; non-UUID/nil is `400`. | [`http/topology.rs::cluster_topology_operation`][topology-http] |
| Removed | `POST /api/v1/cluster/topology/adopt` | Legacy adoption no longer exists; the route returns `404`. | [`router::build_router`][router] |
| Console | `POST /api/v1/cluster/topology/operations/{operation_id}/prepare` | Local per-node re-certification of an admitted request. Every node's recovery monitor drives preparation automatically; this is a manual fallback absent from the engine README. **Not called by the console.** | [`http/topology.rs::prepare_cluster_topology`][topology-http], [`coordinated_recovery/topology.rs`][recovery-topology] |
| Console | `POST /api/v1/pipeline/stop[?local=true]` | `{message:"Pipeline suspended successfully"}` or `500 ErrorBody`. Available in both modes. | [`http/cluster_admin.rs::PipelineControlParams`, `stop_pipeline`][cluster-admin] |
| Console | `POST /api/v1/pipeline/start[?local=true]` | `{message:"Pipeline started successfully"}` or `500 ErrorBody`. Available in both modes. | [`http/cluster_admin.rs::PipelineControlParams`, `start_pipeline`][cluster-admin] |
| Console | `GET /api/v1/pipeline/status` | `{pipeline_state, last_error?}`. | [`http/cluster_admin.rs::pipeline_status`][cluster-admin], [`PipelineState`][db-metrics] |
| Console realtime | `GET /ws/{name}[?token=…&as_of_epoch=u64]` | Browser WebSocket upgrade for a stream or a materialized view; protocol is detailed below. Served during coordinated recovery. | [`http/ws.rs::WsSubscribeParams`, `ws_upgrade`][ws] |
| Diagnostics | `GET /api/v1/cluster/local-evidence` | `LocalEvidenceResponse {schema_version:"laminardb-local-authority-evidence/v1", evidence}`. Process-local, bounded, `Cache-Control: no-store`; no query accepted. | [`http/cluster_evidence.rs::LocalEvidenceResponse`][cluster-evidence], [`LocalProcessAuthorityEvidence`][authority-evidence] |
| Diagnostics | `GET /api/v1/cluster/local-checkpoint-barrier-timings?...` | Requires `after_sequence`; optional `expected_node_id`, `expected_boot_incarnation`, `expected_process_term`. Returns schema v1, process identity, cursor, and a bounded page of at most 64 `CheckpointBarrierTimingRecord`s. `409` means cursor/process conflict, `410` overwritten, `503` unavailable. | [`LocalCheckpointBarrierTimingsQuery/Response/Page`][cluster-evidence], [`CheckpointBarrierTimingRecord/Page`][checkpoint-timing] |

There is no `/api/v1/queries` route. Query/catalog introspection is through SQL (`SHOW QUERIES`, for example), not a REST query-list endpoint. The authoritative registration is [`router::build_router`][router].

### Authentication, startup, and CORS

| Contract | Behaviour | Source file and Rust type/function |
| --- | --- | --- |
| Public probes | `/health`, `/ready`, and `/metrics` are unauthenticated. The console deliberately sends no bearer header. | [`router::build_router`][router] |
| Console bearer | If `server.console_token` is set, protected REST calls require exactly one `Authorization: Bearer …` value. Duplicate and comma-joined values fail closed. With no token the API is open, and configuration validation now **requires** `console_token` for any non-loopback `server.bind`. Topology routes reject the diagnostic token (`401`). | [`auth::HttpAuthPolicy`, `auth_middleware`, `single_bearer_token`][auth], [`config validation`][config-validation] |
| WebSocket bearer | `?token=` is accepted only for `/ws/…`, because browser WebSocket APIs cannot set an Authorization header. It is not accepted as REST authentication. A query string with more than one `token` parameter is now rejected. | [`auth::auth_middleware`, `query_token`][auth] |
| Diagnostics principal | In cluster mode the diagnostic routes accept either the console token or the narrower `diagnostic_read_token`. The diagnostic token requires a separately validated loopback/auth configuration. The routes sit outside console CORS. | [`auth::DiagnosticPrincipal`, `diagnostic_auth_middleware`][auth], [`config validation`][config-validation] |
| Diagnostic bounds | Authenticated diagnostic reads are single-flight, capped at 8 starts per second, and have a 2-second deadline. `HEAD` is explicitly `405`. | [`auth::DiagnosticReadGate`, `diagnostic_bounds_middleware`][auth] |
| Startup serving gate | Every route except the three public probes is `503` while `AppState::serving_rejection()` is set: startup, a lost authority, or a cluster coordinated-recovery round (`server is completing coordinated recovery`). During recovery, committed SQL reads and WebSocket subscriptions are still served because they read committed checkpoints that recovery never changes. Because the gate wraps auth, a `503` does not prove that a supplied token was valid. | [`router::startup_gate_middleware`][router], [`AppState::serving_rejection`][http-state] |
| CORS | `server.console_cors_allowed_origins = [...]` is an exact allow-list. `None` is permissive legacy/dev behaviour. Diagnostics intentionally do not inherit this layer. The allow-list exposes no custom response headers, so a separately hosted console cannot read `x-laminar-topology-operation-id` or `Retry-After`; the console therefore generates its own request identities and recovers an uncertain SQL migration's identity from the error message. | [`router::build_cors_layer`][router], [`ServerSection`][server-config] |

## JSON and SQL contract

### HTTP SQL responses

`SqlResponse` has `result_type` and these variant fields:

| `ExecuteResult` | HTTP fields | Source file and Rust type/function |
| --- | --- | --- |
| `Ddl(DdlInfo)` | `result_type = statement_type`, `object_name` | [`ExecuteResult`, `DdlInfo`][execute-result], [`catalog::execute_sql`][catalog-http] |
| `RowsAffected(u64)` | `result_type="rows_affected"`, `rows_affected` | [`ExecuteResult`][execute-result], [`catalog::execute_sql`][catalog-http] |
| `Metadata(RecordBatch)` | `result_type="metadata"`, `data` | [`ExecuteResult`][execute-result], [`catalog::execute_sql`][catalog-http] |
| `Query(QueryHandle)` | `result_type="query"`, `data`, and `truncated=true` only when capped/timed out | [`catalog::SqlResponse`, `MAX_SQL_RESULT_ROWS`, `SQL_RESULT_TIMEOUT`][catalog-http] |
| Committed or recent read | The query fields plus the observed cut flattened as bare numbers: `epoch`, `checkpoint_id`, `taken_at_ms` (all present or all absent). Only a single `SELECT` takes the committed read path. | [`catalog::SqlResponse`][catalog-http] |
| `Ddl(DdlInfo)` with `topology_operation` (cluster, Running) | HTTP **`202`**, `result_type="TOPOLOGY MIGRATION"`, `object_name` = the canonical object, or every object joined with `", "` for a script, `topology_operation: TopologyAdmissionStatus`. A request whose statements are all topology DDL becomes **one atomic migration** with a server-generated identity; mixing topology DDL with other statements is rejected. The receipt is an admission, not an applied change. | [`catalog::execute_sql`][catalog-http], [`submit_cluster_topology_sql`][db-topology-submission] |

HTTP query collection stops at 1,000 rows or after 5 seconds and returns the collected prefix with `truncated=true`. HTTP SQL explicitly rejects both direct `SUBSCRIBE` and `DECLARE CURSOR FOR SUBSCRIBE`; those belong to pgwire. [`LaminarDB::execute`][db-mod]

Read levels: `latest` reads the runtime after its latest cycle and is the single-node default; a cluster node holds only its part of each view, so it refuses `latest` and defaults to `committed`, which reads every view at one committed checkpoint from every node's checkpointed state. `recent` waits for a checkpoint that holds what the sources had upstream when the read arrived (`[checkpoint].recent_read_interval` can shorten the wait). `min_epoch` makes a committed or recent read wait for that epoch. Errors carry the `[LDB-8003] Committed read: …` prefix. Verified against a 0.45.0 single-node server: `{"read_level":"committed"}` returned `epoch`, `checkpoint_id` and `taken_at_ms` as bare numbers; an uncommitted `min_epoch` returned `504`. [`SQL_REFERENCE.md`][sql-reference]

Arrow JSON uses explicit `null` fields. `Int64`, `UInt64`, and decimal values are encoded as decimal strings; non-finite floats are strings. This avoids JavaScript precision loss in tabular SQL/checkpoint output. Direct serde control-plane `u64`s can still be JSON numbers, so the console uses lossless JSON parsing before normalising them to decimal strings. [`json_encoding::exact_json_encoder_options`][json-encoding]

### Catalog and DDL behaviour

| Area | Contract at the pinned commit | Source file and Rust type/function |
| --- | --- | --- |
| SQL introspection | Implements `SHOW SOURCES`, `SHOW SINKS`, `SHOW STREAMS`, `SHOW MATERIALIZED VIEWS`, `SHOW TABLES`, `SHOW QUERIES`, `SHOW CHECKPOINT STATUS`, `SHOW CREATE SOURCE/SINK` (the DDL exactly as submitted), and `DESCRIBE`, among other normal SQL results. `SHOW STREAMS` lists only streams (views are in `SHOW MATERIALIZED VIEWS`), while `GET /api/v1/streams` lists both; neither lists internal stages (verified on a 0.45.0 server). | [`LaminarDB::execute`][db-mod], [`show_commands.rs`][show-commands], [`StreamingStatement`][sql-statements] |
| `DESCRIBE` schema binding | Keeps `column_name`, `data_type`, `nullable`; when the object has a committed schema binding it adds `schema_origin` (`explicit`, `built_in`, `metadata`, `query`, `sample`), `contract_generation` (u64), `external_field`, and first-row-only `native_contract` (JSON) and `schema_fingerprint`. | [`show_commands.rs`][show-commands] |
| Schema resolution | Sources may omit columns when the connector's discovery is `metadata` or `built_in`; explicit columns stay authoritative. Contracts are frozen at CREATE and persisted (`catalog/schema-contracts-v1.json` locally, the catalog manifest in cluster mode). A connector whose discovery format list is empty speaks a native protocol and rejects a `FORMAT` clause. | [`SchemaCapabilities::validate_native_format`][schema-resolution], [`SCHEMA_RESOLUTION.md`][schema-resolution-doc] |
| Connector identifiers | `FROM`/`INTO` connector names are matched after `to_ascii_lowercase()` only; punctuation is provider-owned. Hyphenated names must be quoted identifiers (`FROM "postgres-cdc"`); `POSTGRES_CDC` resolves to the unregistered `postgres_cdc`. | [`normalize_connector_type`][connector-manager], [`parse_from_connector`][source-parser] |
| Runtime-owned options | Sources reject `laminar.source.name` and `_arrow_schema`; sinks reject `delivery.guarantee` and `_arrow_schema`; any connector option named `format` is rejected in favour of the `FORMAT` clause. Some connectors still advertise these keys. | [`validate_connector_format_options`][connector-manager] |
| Source DDL | `CREATE SOURCE` accepts columns/watermark/`PRIMARY KEY`, connector properties in `FROM …`, `FORMAT … WITH (…)`, and only `buffer_size` in the trailing `WITH`. `OR REPLACE` parses; standalone execution rejects it as non-atomic, while cluster migrations accept it with compiler-certified state preservation. | [`source_parser::parse_create_source`][source-parser], [`ddl/source_sink.rs`][source-sink-ddl] |
| Sink DDL | `CREATE SINK name FROM input [WHERE …] [INTO connector(…)] [FORMAT …]`; a trailing runtime `WITH` is not supported. A sink may read a source directly in embedded and single-node mode; cluster mode requires a stream between them. | [`sink_parser::parse_create_sink`][sink-parser], [`ddl/source_sink.rs`][source-sink-ddl], [`SQL_REFERENCE.md`][sql-reference] |
| Stream/MV DDL | `CREATE STREAM … AS …` and `CREATE MATERIALIZED VIEW … AS … [WITH (retention = …, freshness = …)]`. View options are unquoted keys: `retention` is an interval, `'<n> rows'` or `'unbounded'` (default one hour; a changelog view rejects it); `freshness` is an interval no shorter than the checkpoint interval and needs periodic checkpoints. Intervals take `ms`, `s`, `m`, `h`, `d` (or their long forms); a bare number is seconds. `CREATE STREAM` trailing `WITH` supports only `retain_history`; in cluster mode it is admitted only for a planner-certified non-windowed managed keyed aggregate. `CREATE CONTINUOUS QUERY` parses but execution says to use `CREATE STREAM`. | [`parser/mod.rs`][sql-parser], [`ddl/stream.rs`][stream-ddl], [`ddl/materialized_view.rs`][mv-ddl], [`parse_interval_string`][sql-parser], [`SQL_REFERENCE.md`][sql-reference] |
| Emit clauses | `EMIT AFTER WATERMARK`, `ON WINDOW CLOSE`, `EVERY interval` (`PERIODICALLY` alias), `ON UPDATE`, `CHANGES`, and `FINAL`. | [`EmitClause`, `emit_parser`][emit-parser] |
| Offline topology DDL | Source, sink, connector-backed table/lookup operations and their drops reject `Starting`, `Running`, `ShuttingDown`, and `Faulted`; stop the pipeline first. | [`ensure_offline_topology_ddl_allowed`][catalog-ddl] |
| Limited live topology DDL | Standalone stream/MV create/drop can use the live coordinator only for a running, uncheckpointed, non-temporal topology with an available control channel. Checkpointed (every server), managed-temporal, transient/faulted, or coordinator-less cases reject with `[LDB-6043]`. | [`ensure_topology_ddl_allowed`][catalog-ddl], [`ControlMutation`][catalog-ddl] |
| Cluster topology DDL | In a **Running cluster**, every topology statement (`is_topology_ddl`, which now includes `CREATE`/`DROP MATERIALIZED VIEW`) is routed to the migration path and answered with a `202` receipt. `CREATE`, `CREATE OR REPLACE` and `DROP` of `SOURCE`, `STREAM`, `SINK`, and `CREATE`/`DROP MATERIALIZED VIEW` (no `OR REPLACE`, no `CASCADE`) plan; one migration cannot drop and recreate the same view. Table, lookup and `ALTER SOURCE` statements fail with `[LDB-6066]`. A catalog sealed before topology versioning fails with "the sealed cluster catalog predates topology versioning and must be recreated". | [`is_topology_ddl`][db-mod], [`catalog_changes.rs`][topology-catalog-changes], [`planning.rs`][db-topology-planning] |
| Parsed but unavailable | `ALTER SOURCE` is disabled until catalog/provider mutation is transactional. `RESTORE FROM CHECKPOINT` is parsed but returns unsupported; server recovery is automatic at startup. | [`LaminarDB::execute`][db-mod], [`StreamingStatement`][sql-statements] |

The REST catalog intentionally exposes only sources, sinks, streams, MVs, the lineage graph, and compiled streaming connectors. Tables, lookup tables, query execution plans, and connector delivery contracts do not have dedicated REST catalog shapes at this commit.

### AI SQL

The eight registered marker UDFs are `ai_classify -> Utf8`, `ai_sentiment -> Float64`, `ai_embed -> List<Float32>`, and `ai_extract`, `ai_complete`, `ai_summarize`, `ai_translate`, `ai_gen -> Utf8`. Markers are registered as known SQL functions, but actual inference needs `[ai.providers]`, `[ai.defaults]`, and `[models.*]` runtime configuration; an un-rewritten marker errors if evaluated directly. Remote inference is behind the `laminar-db/remote` Cargo feature and local inference behind `laminar-db/local`; the server dependency enables `api`, `remote`, and `local`. Cluster query admission rejects AI state because it lacks a vnode-keyed rebalance lifecycle. There is no AI HTTP endpoint. [`ai_udf::AiFunctionMarker`, `ai_function_markers`][ai-udf], [`AiSection`, `ProviderConfig`, `ModelConfig`][server-config], [`laminar-db features`][db-cargo], [`server laminar-db dependency`][server-cargo], [`ddl/cluster_checks.rs`][cluster-checks]

## Checkpoints and managed state

| Contract | Exact shape/semantics | Source file and Rust type/function |
| --- | --- | --- |
| Manual result | `{success:bool, checkpoint_id:u64, epoch:u64, duration_ms:u64, error?, failure_disposition?}`. Disposition serialises as `retryable` or `requires_recovery`. | [`CheckpointResponse`][checkpoints-http], [`CheckpointFailureDisposition`][checkpoint-coordinator] |
| Current status | One exact-JSON row: `checkpoint_id`, `epoch`, `timestamp_ms`, `sources`, `sinks`, `completed_this_runtime`. All integer columns are Arrow `UInt64` and therefore strings on this HTTP boundary. | [`build_show_checkpoint_status`][show-commands], [`cluster_checkpoints`][checkpoints-http] |
| Server configuration | `[checkpoint]`: `url` (default temp-dir `file://…/laminardb`), `interval` (10s), **new** `recent_read_interval` (unset: recent reads wait for `interval`), `timeout` (120s), **new** `sink_epoch_gate_stall_timeout` (must exceed `interval` + `timeout`), `storage` map, `max_node_data_bytes` (resolved default 512 MiB). No `max_retained` or state-tier selector exists. | [`CheckpointSection` and defaults][server-config], [`resolved_checkpoint_node_data_bytes`][server-mod] |
| Managed working state | `[server].pipeline_max_managed_state_bytes` (unset → 256 MiB). `managed_state_accounted_bytes{operator,phase}` is a lower-bound charge, not RSS; **new** `managed_state_budget_ratio` is accounted state over that budget, and 1 halts the pipeline. | [`ServerSection`][server-config], [`LaminarConfig`, `DEFAULT_MAX_MANAGED_STATE_BYTES`][db-config], [`FlowMetrics`][flow-metrics] |
| Other memory limits | `[server]` keys, all per DB/node and none a process-RSS cap: `datafusion_memory_limit_bytes` (256 MiB), `source_queue_max_bytes` (64 MiB), `reference_table_max_rows`/`_bytes`, `materialized_view_max_rows`/`_bytes`, `materialized_view_read_cache_bytes`, `pipeline_max_input_buf_batches`, `pipeline_max_input_buf_bytes`. **New** `memory_budget_bytes{area}` exports the per-node budgets (`checkpoint_capture`, `datafusion`, `managed_state`, `source_queue`, `subscription_logs`, `view_read_cache`). | [`ServerSection`][server-config], [`FlowMetrics`][flow-metrics] |
| Restore | `RESTORE FROM CHECKPOINT` is not implemented. Startup/recovery owns restore authority. | [`LaminarDB::handle_restore_checkpoint`][db-mod] |

## Cluster lifecycle and assignment ABI

`NodeState` has exactly `Joining`, `Active`, `Suspected`, `Draining`, and `Left`. `NodeInfo` is `{id: NodeId(u64), name, rpc_address, state, metadata, last_heartbeat_ms}` and `NodeMetadata` is `{cores, memory_bytes, failure_domain, tags, version}`. It has no Raft fields and no owned-partition list. Only `Active` nodes are assignable. [`NodeState`, `NodeMetadata`, `NodeInfo`, `assignable_node_ids`][discovery]

`AssignmentSnapshot` is:

```text
version: u64
partitioning_abi_version: u16
vnodes: BTreeMap<u32, NodeId>
participants: Vec<CheckpointParticipant>
updated_at_ms: i64
draining: bool
drain_transition: Option<AssignmentDrainTransition>
```

The drain transition binds predecessor and target `CheckpointAssignmentFence`s plus `LeaderProof`; participant identities include node ID and boot incarnation. The partitioning ABI constant is `2`. Key groups are a typed range `1..=65535`; the common default is 256, but `[server].key_groups` is mode-neutral and configurable, so the console derives cardinality from the returned map rather than assuming 256. [`AssignmentSnapshot`][assignment-snapshot], [`AssignmentDrainTransition`, `CheckpointAssignmentFence`, `CheckpointParticipant`, `LeaderProof`][checkpoint-assignment], [`KeyGroupCount`, `PARTITIONING_ABI_VERSION`, `DEFAULT_KEY_GROUP_COUNT`][vnode]

Direct serde control-plane node, assignment, fence, and term IDs may exceed JavaScript's safe integer range. They are parsed losslessly and rendered as decimal strings by this console.

Pipeline `start`/`stop` acts locally first. In cluster mode, omitting `local=true` sends concurrent fire-and-forget requests to known peers; peer errors are logged and do not fail the initiating response. A successful response proves only the local operation, not cluster-wide convergence. [`fan_out_pipeline_control`][cluster-admin]

The `/cluster`, `/cluster/nodes`, `/cluster/vnodes`, `/cluster/leader` and `/cluster/checkpoints` wire shapes are unchanged since the 0.32 review. `/cluster/vnodes/load` is new (see the route matrix).

### Rescaling, drain and recovery

There is **no rescale API**. Vnodes (`server.key_groups`) are fixed per deployment; owners are stable `node_id` processes assigned by unweighted rendezvous hashing. Scale out by starting a node with a new stable `node_id` (added after the rebalance debounce and a handoff checkpoint). Scale in with SIGTERM: the node reports `Draining` and waits up to `server.drain_timeout` (default `checkpoint.timeout` + 30 s, and at least `checkpoint.timeout`) for its vnodes to move; on timeout it exits fenced with `graceful drain incomplete` and survivors recover its vnodes from the last committed checkpoint. A process counts its own vnodes in `placement_owned_vnodes`. While `ClusterTopologyStatus.live_migration` is set the complete owner map is frozen and only same-slot replacement of a failed process is admitted. [`server README: rescaling`][server-readme], [`ServerSection::drain_timeout`][server-config], [`placement metrics`][placement-metrics]

Placement never moves a vnode by load, and more owners do not split one vnode. `GET /cluster/vnodes/load` shows how each keyed operator's state spreads: a vnode with high input and few groups is a hot key (spread it with a salted two-stage aggregate); one with many groups and bytes holds many warm keys; a global aggregate or keyless window keeps its state on vnode 0, and a global aggregate counts no applied rows. `applied_rows` counts since the operator was built on the answering node, so a rate needs two reads. The per-node `vnode_state_bytes_max`, `vnode_state_bytes_mean`, `vnode_groups_max` and `vnode_hottest{operator}` gauges summarise the same skew in every mode. [`vnode_load.rs`][vnode-load], [`FlowMetrics`][flow-metrics]

## Cluster topology migrations

A Running cluster changes its source/stream/sink/materialized-view graph through durable, payload-bound migration requests admitted between two checkpoints. Every required owner process certifies the candidate, the cluster pauses at one reconciled old-topology checkpoint cut, the target catalog commits atomically, and intake resumes after an owner-complete Release. A new view over a preserved upstream is seeded from that upstream's rows at the cut.

### Wire types

Rust `u64`/`usize` values are JSON numbers (parsed losslessly); UUIDs are canonical lowercase hyphenated strings; `TopologyVersion` is a `NonZeroU64` number (topology 1 is the startup catalog the leader sealed); `TopologyOperationId` is a non-nil UUID. Request bodies deny unknown fields.

| Type | Shape | Source |
| --- | --- | --- |
| `ClusterTopologyStatus` | `catalog: TopologyCatalogState`, `committed_version: u64 \| null`, `locally_active_version: u64 \| null` (this process is Running with live authority and released intake at the committed version), `live_migration: u64 \| null`, `journal {retained, capacity}` (capacity 64, no compaction yet). | [`db/topology/mod.rs`][db-topology] |
| `TopologyCatalogState` | Internally tagged by `state`: `uninitialized`; `versioned {baseline: TopologyBaseline, committed?}` (`committed` omitted while topology 1 is current). **Changed:** `legacy_sealed` was removed; the console rejects it as an unknown state. | [`topology/mod.rs`][core-topology] |
| `CatalogManifestRef` | `{version: u16, sha256, encoded_len: u64, entry_count: u32}` | [`catalog_manifest/mod.rs`][catalog-manifest] |
| `ClusterTopologyRequest` | `{operation_id, expected_parent_version, statements: string[]}`; 1–64 statements, ≤ 256 KiB in total, one statement per entry. | [`db/topology/submission.rs`][db-topology-submission] |
| `TopologyBaseline` | `{protocol_version, topology_version: 1, manifest, deployment_id, operation_id, authority_sequence}` (renamed from `LegacyTopologyBaseline`; the leader writes it when it seals the startup catalog) | [`topology/mod.rs`][core-topology] |
| `TopologyAdmissionStatus` | `{operation_id, plan {sha256, encoded_len}, admitted_by: LeaderProof, admitted_sequence, status_sequence, state, cut?, preparation?, migration_root?, target_preparations?, commit?, activation?}`. The Rust field `phase` is serialized as `state`. | [`admission.rs`][topology-admission] |
| `TopologyCommit` | `{protocol_version, operation_id, parent_version, parent_manifest, topology_version, manifest, authority_sequence}` | [`commit.rs`][topology-commit] |
| `TopologyActivation` | `{leader, recovery_round?, assignment, processes[], authority_sequence, installations[], release? {authority_sequence}}` | [`activation.rs`][topology-activation] |
| `ClusterTopologyValidation` | `{validation_format_version, scope: "local_candidate_plan", deployment_id, parent_version, target_version, parent_manifest, target_manifest, parent_pipeline, target_pipeline, environment_sha256, compatibility_sha256, statements, objects[], requires_processing_pause, required_before_activation[]}` | [`compatibility.rs`][topology-compatibility] |
| `ClusterTopologyObjectPlan` | `{name, kind, catalog_generation, transition: preserve \| add_future_only \| remove, initialization: preserve_exact_cut \| future_only_at_cut \| empty_managed_state_at_cut \| seed_from_upstream_at_cut \| resolve_source_positions_once \| retire_at_cut, definition_sha256, compatibility_sha256, dependencies, schema_sha256 \| null, managed_state_contract \| null}`. **New:** `seed_from_upstream_at_cut` for a view created over a preserved non-source changelog, and the `view_result_v1` managed-state contract for a view's result. `kind` includes `materialized_view`. | [`compatibility.rs`][topology-compatibility], [`planning.rs`][db-topology-planning], [`CatalogObjectKind`][core-catalog] |

The console validates the fields it renders (identity, phase, sequences, commit, activation coverage) and keeps the remaining evidence (leader proofs, cut inventory, certificates) losslessly for inspection rather than re-modelling it.

### Phases

`state` is internally tagged by `phase`:

| Phase | Meaning |
| --- | --- |
| `planned` | Request reserved; graph and catalog still belong to the parent. |
| `preparing` | Participants certify the exact candidate; intake stays open. |
| `quiescing` | One old-topology checkpoint barrier and sink settlement are in progress. |
| `cut_prepared` | Every process applied the cut and holds intake. |
| `committed` | Catalog and migration root committed. **Irreversible**; cannot abort; the target is not yet running and output/intake are not authorized. |
| `activating` | Installation receipts for the target runtime are being collected with intake held. |
| `active` | Participant-complete Release committed (`activation.release` present). Terminal success; each node's local activation is observed separately through its own `locally_active_version`. |
| `aborted {reason}` | Only before commit. `reason`: `requested`, `leader_changed`, `recovery`, `checkpoint_aborted`. |

A phase that makes no progress for 180 s triggers coordinated recovery automatically.

### Errors and retries

Topology write routes (submit, and topology failures on `/api/v1/sql`) return `{error, code}`; other routes return `ErrorBody`. Codes: `LDB-6060` invalid, `6061` parent conflict / unknown operation, `6062` fenced, `6063` protocol unsupported (including runtime DDL before the leader has sealed the catalog), `6064` contended/timeout/busy, `6065` authority failed, `6066` change unsupported. Status mapping: conflict `409`; invalid/SQL `400`; protocol/unsupported `422`; planning busy `429`; contended/read or planning timeout `504`; other topology errors and shutdown `503` (including a coordinated-recovery round); body over the limit `413`; JSON rejection (unknown field, nil UUID, version 0) `422`. `429` and `504` carry `Retry-After: 1`. [`topology_write_error`][topology-submission-http], [`error codes`][error-codes]

After a `503`/`504` (or a network failure) the admission outcome is uncertain. The console keeps the same operation identity and payload, tracks the identity's durable status, and offers a retry that reuses both. An uncertain SQL migration reports `"…; topology operation <uuid> may be admitted; query status and retry the same identity"`; the console extracts that identity because the CORS allow-list hides the response header. [`DbError::TopologySubmission`][db-error]

### Operator workflow implemented by the console

1. **Validate** (optional, effect-free, local to the answering node) against `committed_version`; the console renders each object's transition and initialization and the activation requirements still outstanding. Validation is rejected while process functions are bound. The console also checks locally that every statement is a supported migration statement and that no view is dropped and recreated in one request.
2. **Submit** with a fresh UUID behind a confirmation; reuse that UUID for any retry of the identical payload (reusing it for a different payload is a `409`). Admission is a `409` while the journal is full, while another topology operation, a recovery, or an assignment drain/handoff is unresolved, or when the expected parent no longer matches; a checkpoint in flight is `504` (contended) and retryable with the same plan. [`topology_admission`][topology-admission-lease]
3. **Track** `GET /operations/{id}` until `active` or `aborted`, then compare `locally_active_version` with the committed target on the connected node. The console does not call `/prepare`.

Migrations can also come from `/api/v1/sql`: a request of one or more topology DDL statements is one atomic migration with one receipt, tracked the same way. While a node is uninitialized (`catalog.state = uninitialized`) runtime DDL and migrations are refused; there is no adoption step any more.

## Subscription protocols

### Browser WebSocket

| Contract | Exact behaviour | Source file and Rust type/function |
| --- | --- | --- |
| Path/target | One subscription per `/ws/{name}`; name is 1–1024 UTF-8 bytes. Local runtimes accept resolved streams or MVs. Cluster mode accepts **any materialized view** (served by any node from committed checkpoints) and named, non-windowed, planner-certified managed keyed aggregate streams with `VnodePartitioned` output; stateless streams, global aggregate streams, joins, windows, arbitrary UDAFs, and uncertified plans fail closed before backend I/O. Bare sources, internal stages, unknown objects, and unresolved schemas are `404`. | [`ws_upgrade`][ws], [`lookup_subscription_schema`, `open_subscription`][db-mod], [`open_cluster_subscription_inner`][cluster-subscription-db], [`distribution::plan`][subscription-distribution], [`cluster view reader`][cluster-view-reader] |
| Runtime/delivery | Local delivery remains the existing in-memory live log. In cluster mode every server node is a gateway over checkpoint-committed immutable output segments in shared storage. Output appears only after a complete whole-cluster checkpoint commit; the gateway is not a vnode-owner relay. | [`open_subscription`][db-mod], [`ClusterSubscriptionReader`][cluster-reader], [`committed checkpoint subscription output`][checkpoint-subscription-output] |
| Start | **Streams:** locally, no `as_of_epoch` means the live tail and `n` replays after an in-memory retained barrier. In cluster mode, tail captures the current authoritative committed checkpoint frontiers and excludes older rows; before any committed checkpoint it opens successfully and waits for the first commit. `n` starts each partition at epoch `n`'s exclusive frontier, replays later retained committed intervals, then follows later commits. **Views (new):** a subscription first delivers the view's rows, then each change. Locally the snapshot is the view after the latest cycle, and `as_of_epoch` is rejected (`0A000`; the browser sees the upgrade fail). In a cluster the snapshot is the view at the newest committed checkpoint, or at `as_of_epoch=n` while checkpoint `n` is retained, followed by a progress frame for that epoch; each later checkpoint then delivers the change since the previous one, netted over the interval. | [`WsSubscribeParams`][ws], [`SubscribeStart`, `cursor_after_retained_epoch`][subscription-registry], [`ClusterSubscriptionReader::open`][cluster-reader], [`cluster view reader`][cluster-view-reader], [`SQL_REFERENCE.md`][sql-reference] |
| Retention/resumption | Local `retain_history` is byte-bounded and in-memory. Cluster history is a byte-bounded suffix of verified immutable Arrow segments reachable from retained committed indexes; it survives process restart but can be pruned. Replay is checkpoint-granular, not a named-consumer acknowledgement: disconnecting part-way through an interval can replay that interval. Resume tokens have internal types/errors but are not issued or accepted by the HTTP/WS query contract; `AS OF EPOCH` is the exposed mechanism. | [`subscription registry`][subscription-registry], [`stream DDL`][stream-ddl], [`subscription manifest`][subscription-manifest], [`cluster reader admission`][cluster-reader] |
| Ordering | Cluster `partition_sequence` is contiguous only within one stream generation and vnode output partition. Gateway interleaving is fair but has no cross-partition arrival, event-time, SQL-sort, or total-order meaning. WebSocket `sequence` and cluster `log_sequence` are connection/gateway-local compatibility cursors, not durable resume positions. | [`ClusterSubscriptionFrameMetadata`, `PortalFrame`][subscription-portal], [`gateway merge`][cluster-gateway] |
| Upgrade errors | Local status mappings remain `404` missing, `409` uncommitted epoch, `410` pruned replay, and `500` open failure. Cluster additionally maps unsupported plan to `400`; generation mismatch/uncommitted epoch to `409`; pruned/expired/lost retention to `410`; backend unavailable to `503`; other integrity failures to `500`. Auth is `401`; serving fence/slot exhaustion is `503`. | [`ws_upgrade`][ws], [`ClusterSubscriptionError`][subscription-error], [`SubscriptionOpenError`][subscription-registry] |
| Capacity/heartbeat | Global 10,000 connection slots; inbound frame/message 4 KiB; outbound text frame 1 MiB; write deadline 5s; server ping every 15s; disconnect after two unanswered pings. | [`MAX_WS_*`, `WsPongDeadline`][ws] |
| Client frames | Protocol `Close`, `Ping`, and `Pong` are accepted. Application text or binary receives terminal `error` code `unsupported_client_message`; no application-level subscribe/ack/resume message is accepted. | [`handle_inbound_message`][ws] |

All application outbound messages are JSON text. Every sequence/cursor integer is a decimal string, and per-connection `sequence` starts at `"0"` and increments once per emitted application frame.

| Frame | Required fields | Terminal behaviour | Source file and Rust type/function |
| --- | --- | --- | --- |
| `data` | Always: `type`, `subscription_id`, `data` row array, `sequence`, `log_sequence`, `row_offset`, `row_count`. Cluster **stream** frames additionally carry all of `stream_generation` (64-character lowercase SHA-256), `partition` (vnode `u16`), `partition_sequence` (`u64`), and `committed_epoch` (`u64`). Cluster **view** frames carry only `committed_epoch` (`u64` string) and `snapshot` (bare boolean: `true` for the rows at a cut, `false` for a change). A changelog view's rows include `__weight` (Int64 decimal string): snapshot rows are `+1`, an update is a `-1`/`+1` pair; an append-only view sends plain rows. | Continues. One logical batch can be split into multiple bounded WebSocket frames. The console deduplicates cluster stream replay by `(stream_generation, partition, partition_sequence, row_offset)`, never by gateway-local `log_sequence`. View rows are **folded by value and weight instead of deduplicated**: on a 0.45.0 single-node server the snapshot frame and the first change frame shared `log_sequence`/`row_offset`, so position-based deduplication would drop a change. A reconnect starts a new fold because the snapshot is sent again. | [`next_ws_data_frame_with_metadata`, `ws_cluster_data_fields`, `forward_portal_batch`][ws], [`StreamGeneration`, `OutputPartitionId`, `PartitionSequence`][subscription-identity], [`ClusterSubscriptionFrameMetadata`][subscription-portal] |
| `progress` | `type`, `subscription_id`, `epoch`, `checkpoint_id`, `log_sequence`, `through_log_sequence`, `sequence`; cluster stream frames additionally carry `stream_generation`; view progress frames carry none. | Continues. In cluster mode it is emitted only after the complete interval for that whole-cluster checkpoint has been delivered; durably recording it after preceding rows provides the exposed epoch replay boundary. | [`ws_progress_json_with_metadata`][ws], [`ClusterSubscriptionFrameMetadata::Progress`, `PortalFrame::Barrier`][subscription-portal] |
| `gap` | `type`, `subscription_id`, `code="subscription_lagged"`, `message`, `skipped_messages`, `sequence` | Disconnects. | [`ws_gap_json`][ws], [`PortalFrame::Lagged`][subscription-portal] |
| `error` | `type`, `subscription_id`, `code`, `message`, `sequence` | Disconnects. Local adapter codes include `row_too_large`, `serialization_failed`, `subscription_failed`, and `unsupported_client_message`. Post-upgrade cluster failures use stable `LDB-6020` through `LDB-6037` codes for admission, generation/epoch/retention, integrity, fencing, lag, backend, and protocol failures. | [`ws_error_json`, `forward_portal_envelope`, `handle_inbound_message`][ws], [`ClusterSubscriptionError::code`][subscription-error], [`subscription error codes`][error-codes] |

The browser API hides a failed upgrade's HTTP response body/status. The worksheet therefore reports the socket failure and links it to the documented status possibilities instead of inventing an application error frame.

### `AS OF EPOCH` and pgwire

| Transport | `AS OF EPOCH` | Other subscription clauses/constraints | Source file and Rust type/function |
| --- | --- | --- | --- |
| Browser WebSocket | Yes, query `as_of_epoch=u64`. | No server-side `WHERE`; no application client messages. | [`WsSubscribeParams`][ws] |
| PostgreSQL wire `SUBSCRIBE` | Yes, SQL `SUBSCRIBE name AS OF EPOCH n`, including the committed cluster backend. | Supports `WHERE` and parses `WITH (…)`. Six trailing text metadata columns remain fixed: `__laminar_kind`, `__laminar_epoch`, `__laminar_checkpoint_id`, `__laminar_log_sequence`, `__laminar_row_index`, `__laminar_through_sequence`. Cluster partition metadata is not injected into SQL rows. Extended execution/FETCH stays positive and bounded. | [`SubscribeStatement` and parser][subscribe-parser], [`pgwire/subscription.rs`][pgwire-subscription], [`pgwire cursor`][pgwire-cursor] |
| HTTP SQL | No subscription execution. | Direct/cursor `SUBSCRIBE` is rejected in `/api/v1/sql`. | [`LaminarDB::execute`][db-mod] |

Pgwire simple-query `SUBSCRIBE` is rejected as unbounded. Extended query execution must request a positive bounded `Execute(max_rows)`, or clients can use an explicit transaction cursor and bounded `FETCH`. [`pgwire/dispatch.rs`][pgwire-dispatch], [`pgwire integration tests`][pgwire-tests]

Discrepancy: the SQL parser preserves `WITH ('snapshot'='true')`, but `open_portal_for_subscribe` does not inspect `SubscribeStatement.options`; at this commit that option still has no execution effect. A view subscription now starts with the view's rows regardless, and a stream subscription has no snapshot. Both WebSocket and pgwire use the same backend-neutral `SubscribeStart::AsOfEpoch` path. [`subscribe_parser.rs`][subscribe-parser], [`open_portal_for_subscribe`][pgwire-subscription], [`LaminarDB::open_subscription`][db-mod]

## Connectors and admission

### Compiled registry surface

The server's default feature set includes process-remote, Kafka, WebSocket, all configured Delta backends/catalogs, Iceberg, PostgreSQL CDC and sink, MongoDB CDC/sink, NATS, files, OTel, parquet lookup, cluster, and AWS/GCS/Azure object stores; `kafka-zstd`, `iceberg-gcs`, `iceberg-azure` and the `checkpoint-*` backends are optional. **New optional features, off by default:** `rabbitmq`, `ibmmq` (loads IBM's MQ client library at run time), `fix` (builds the QuickFIX C++ engine) and `fpml` (adds `FORMAT FPML` to files, Kafka, RabbitMQ and IBM MQ sources and FpML fields to FIX). The engine guides state that the prebuilt Linux (glibc), macOS and Windows binaries include `fix` and `fpml`; the Docker image includes none of the four (verified: a 0.45.0 image lists no such connector and no `fpml` format). Generator is always registered. `GET /api/v1/connectors` returns only the streaming source/sink registries, so the table/lookup-only `postgres` and `mongodb` registrations are not listed. [`laminar-server Cargo features`][server-cargo], [`register_builtin_connectors`][db-mod], [`ConnectorRegistry`][connector-registry]

| Registry name | Streaming role(s) compiled by default | Additional table/lookup registration | Source file and Rust type/function |
| --- | --- | --- | --- |
| `generator` | Source | None | [`register_generator_source`, `GeneratorSource::contract`][generator] |
| `kafka` | Source and sink | None | [`register_kafka_source/sink`][kafka-mod] |
| `postgres-cdc` / `postgres-sink` | CDC source / sink | `postgres` snapshot table source and on-demand lookup | [`postgres/cdc/mod.rs`][postgres-cdc], [`postgres sink`][postgres-sink] |
| `delta-lake` | Source (change data feed or snapshot) and sink | Table source and lookup | [`lakehouse/mod.rs`][lakehouse-mod] |
| `iceberg` | Source and sink | Table source and lookup | [`lakehouse/mod.rs`][lakehouse-mod] |
| `websocket` | Client source; client/server sink modes | None | [`websocket/mod.rs`][websocket-connector] |
| `mongodb-cdc` / `mongodb-sink` | CDC source / sink | `mongodb` on-demand lookup | [`mongodb/mod.rs`][mongodb-mod] |
| `files` | Source and sink | None | [`files/mod.rs`][files-mod] |
| `otel` | Source | None | [`otel/mod.rs`][otel-mod] |
| `nats` | Source and sink | None | [`nats/mod.rs`][nats-mod] |
| `rabbitmq` (**new**, `rabbitmq` feature) | Source (classic or quorum queue) and sink (one exchange, publisher confirms) | None | [`rabbitmq/mod.rs`][rabbitmq-mod], [`RABBITMQ.md`][rabbitmq-doc] |
| `ibmmq` (**new**, `ibmmq` feature) | Source and sink over the MQI under syncpoint | None | [`ibmmq/mod.rs`][ibmmq-mod], [`IBMMQ.md`][ibmmq-doc] |
| `fix` (**new**, `fix` feature) | Initiator source with a durable receive journal | None | [`fix/mod.rs`][fix-mod], [`FIX_SOURCE.md`][fix-doc] |

There is no MySQL CDC built-in at this commit. FpML is a format (`FORMAT FPML`, `fpml.profile`), not a registry entry. Registry presence means “compiled and discoverable,” not “admitted for this delivery mode/topology.” [`FPML_SOURCE.md`][fpml-doc]

`ConnectorInfo` is `{schema_capabilities, name, display_name, version, is_source, is_sink, config_keys}`; `ConfigKeySpec` is unchanged (`{key, description, required, default: string | null}`). `SchemaCapabilities` is `{discovery: explicit | built_in | metadata | query, metadata_formats, built_in_formats, query_derived, bounded_sampling, preparation: none | explicit_table_creation | explicit_registration}`. Connector entries are per direction: a connector registered as both source and sink appears once in each list with direction-specific keys and capabilities. Accepted-but-unadvertised keys exist (for example Kafka `schema.registry.value.subject|version|id` and `schema.registry.auto.register`, Delta sink `auto.create`, MongoDB sink `replay.source.namespace`), so the wizard offers free-form additional options. [`ConnectorInfo`][connector-config], [`SchemaCapabilities`][schema-resolution]

### CDC and change-feed sources

| Connector | Required DDL shape | Modes and emitted rows | Deployment boundary |
| --- | --- | --- | --- |
| `postgres-cdc` | Explicit columns (a subset is allowed) and a `PRIMARY KEY` equal to the table's non-deferrable primary key; non-key columns nullable; no `FORMAT`. Required options `host`, `database`, `slot.name` (prefix ≤ 46 bytes of `[a-z0-9_]`; slots are `<prefix>_<16 hex>`), `publication` (exactly the one table), `table` (`schema.table`). Requires PostgreSQL 17+ and `REPLICA IDENTITY FULL`. **New** `change.time.column` (declared non-key `TIMESTAMP NOT NULL`). | `output.mode=upsert` (default) emits keyed puts and key-only tombstones; `changelog` emits weighted images and needs `snapshot.mode=initial` plus a trailing `__weight BIGINT NOT NULL`. `snapshot.mode=initial` (default) copies the table through a resumable chunked snapshot sized by `max.buffered.bytes`. | At-least-once in every mode. **Changed:** a cluster runs it on one node at a time (the owner of its home vnode); there an upsert source may only be a temporal join's right side or an interval-join input, and a copying source cannot be added to a running cluster. |
| `mongodb-cdc` | Required `connection.uri`, `database`, `collection`. **New** `change.time.column` for document mode. | `output.mode=history` (default) emits a fixed change-event schema (columns may be omitted). `document` is a typed keyed projection: `PRIMARY KEY` on `_id` (plus shard keys), nullable non-key columns, `full.document.mode=required`, no `pipeline`. `snapshot.mode=never` (default) or `initial`. | At-least-once (best effort also on one node). **Changed:** a cluster runs it on one node at a time and only with `snapshot.mode=never`. |
| `delta-lake` source | Required `table.path` (local, `s3://`, `az://`, `gs://`, or `uc://catalog.schema.table`); no `FORMAT`. | `read.mode=changes` (default) reads the change data feed (`delta.enableChangeDataFeed=true`) and emits table columns plus trailing `__weight BIGINT NOT NULL`; `starting.version` unset/`<n>`/`latest`. `read.mode=snapshot` reads once. Unity Catalog credential vending via `catalog.client_id`/`catalog.client_secret`. | **Changed:** the change feed is exactly-once certified. A cluster runs it on one node at a time and only on object storage or `uc://`; a local table, a Glue catalog, `read.mode=snapshot` and adding it to a running cluster are rejected. |

A keyed-upsert source can feed direct sinks keyed on exactly its primary key (PostgreSQL `write.mode=upsert` with `changelog.mode=true`, Delta `write.mode=upsert`); in cluster mode the sink's input must be placed by that key, and Delta upsert is rejected. Otherwise it must be owned by a route that keeps keyed state. [`SQL_REFERENCE.md`][sql-reference], [`connectors README`][connectors-readme]

### Delivery and cluster admission

The engine now generates [`docs/DELIVERY_GUARANTEES.md`][delivery-guarantees] from its admission code; it replaces the per-connector contract table of earlier reviews. A pipeline runs under one guarantee (`[server] delivery`, default `at_least_once`); every source and sink must admit it, admission happens before any connector I/O, and a composition is never downgraded silently. Best effort (BE) is not available in cluster mode. Exactly-once (EO) needs a source certified for exact replay and a sink that publishes each checkpoint's output in one fenced step.

| Source | Embedded / single-node | Cluster |
| --- | --- | --- |
| Kafka, Kafka (Debezium) | EO, ALO, BE | EO, ALO |
| PostgreSQL CDC | ALO | ALO |
| MongoDB change stream | ALO, BE | ALO |
| Delta Lake change feed (object storage) | EO, ALO, BE | EO, ALO |
| Delta Lake change feed (local table) | EO, ALO, BE | rejected |
| Iceberg snapshot read | BE | rejected |
| Iceberg append read / with `read.splits` | EO, ALO, BE | rejected / EO, ALO |
| Files / object store with `splits` | EO, ALO, BE | rejected / EO, ALO |
| RabbitMQ, IBM MQ | ALO | ALO |
| NATS JetStream / `consumer.mode='replay'` (with or without `splits`) | BE / EO, ALO, BE | rejected / EO, ALO |
| WebSocket, OpenTelemetry | BE | rejected |
| FIX TagValue | EO, ALO | rejected |
| Generator / with `splits` | EO, ALO, BE | rejected / EO, ALO |

| Sink | Embedded / single-node | Cluster |
| --- | --- | --- |
| Kafka, Kafka upsert | EO, ALO, BE | EO, ALO |
| Delta Lake append (S3/S3A) | EO, ALO, BE | EO, ALO |
| Delta Lake append (Azure) | EO, ALO, BE | ALO |
| Delta Lake upsert | ALO, BE | rejected |
| Iceberg append (REST + S3) | EO, ALO, BE | EO, ALO |
| PostgreSQL, PostgreSQL upsert, MongoDB, MongoDB upsert | ALO, BE | ALO |
| Files | ALO, BE | rejected |
| RabbitMQ, IBM MQ, NATS JetStream | ALO, BE | ALO |
| WebSocket server | BE | rejected |

Under exactly-once every Kafka sink needs `commit.topic` (a compacted topic distinct from `topic`) and rejects `dlq.topic`; a cluster Kafka exactly-once or upsert sink also needs `partition.count`, and its input is placed by key. The source-level rules the console restates as wizard notes: a CDC, Delta, RabbitMQ or IBM MQ cluster source runs on one node at a time; MongoDB needs `snapshot.mode=never` in a cluster; IBM MQ needs `queue.manager` in a cluster; FPML sources are rejected in a cluster.

Stale engine prose: `docs/SQL_REFERENCE.md` (RabbitMQ and IBM MQ section) still says cluster mode rejects RabbitMQ and IBM MQ sources. The admission code admits them: `rabbitmq_runs_in_cluster_on_one_node_at_least_once` and `ibmmq_runs_in_cluster_on_one_node_at_least_once` admit each source in cluster mode at-least-once on one node at a time and reject exactly-once as not production-certified, matching the generated matrix, the connector guides and the 0.45.1 changelog. The console follows the admission code. [`connector_admission_tests.rs`][connector-admission-tests], [`SQL_REFERENCE.md`][sql-reference], [`RABBITMQ.md`][rabbitmq-doc], [`IBMMQ.md`][ibmmq-doc]

`ConnectorInfo` still carries no delivery or admission contract, so the console's notes are a restatement of the matrix at this commit, not discovery; the server stays authoritative. Process functions reject exactly-once and require at-least-once in cluster mode. [`ServerSection::delivery`, `default_delivery`][server-config], [`source_admission.rs`][source-admission], [`sink_admission.rs`][sink-admission]

## Metrics contract

The registry namespace is `laminardb`. Every LaminarDB-created family therefore has a `laminardb_` prefix and the server supplies constant `instance` and `pipeline` labels. Histograms additionally expose the standard `_bucket{le}`, `_sum`, and `_count` series. The Linux-only process collector is supplied by `prometheus 0.14.0`. [`build_registry`][server-metrics], [`Cargo.lock`][cargo-lock]

### Engine and server families

| Type | Names after `laminardb_` prefix | Variable labels | Source file and Rust type |
| --- | --- | --- | --- |
| Counter | `events_ingested_total`, `events_emitted_total`, `events_dropped_total`, `cycles_total`, `batches_total`, `queries_compiled_total`, `queries_cached_plan_total`, `cycles_backpressured_total`, `mv_updates_total`, `checkpoints_completed_total`, `checkpoints_failed_total`, `sink_write_failures_total`, `sink_write_timeouts_total`, `sink_task_channel_closed_total`, `window_late_dropped_total`, `events_null_timestamp_total`, `temporal_filter_inserts_total`, `temporal_filter_retracts_total`, `temporal_filter_dropped_total`, `pipeline_faults_total`, `pipeline_cycle_errors_total`, `pipeline_restarts_total`, `coordinated_recoveries_total`, `coordinated_recovery_failures_total`, `shuffle_delivery_loss_incidents_total` | None beyond constants | [`EngineMetrics`][engine-metrics] |
| Counter vec | `shed_records_total` | `stream` | [`EngineMetrics`][engine-metrics] |
| Counter vec | `sink_filter_rejected_rows_total` | `sink` | [`EngineMetrics`][engine-metrics] |
| Counter vec | `lookup_cache_hits_total`, `lookup_cache_misses_total`, `lookup_source_errors_total` | `table` | [`EngineMetrics`][engine-metrics] |
| Cluster subscription counter | `cluster_subscription_open_total`, `cluster_subscription_open_failures_total`, `cluster_subscription_frames_committed_total`, `cluster_subscription_rows_committed_total`, `cluster_subscription_bytes_committed_total`, `cluster_subscription_segments_written_total`, `cluster_subscription_segment_write_failures_total`, `cluster_subscription_manifest_failures_total`, `cluster_subscription_integrity_failures_total`, `cluster_subscription_stale_writer_rejections_total`, `cluster_subscription_sequence_gaps_total`, `cluster_subscription_replay_bytes_total`, `cluster_subscription_replay_frames_total`, `cluster_subscription_replay_pruned_total`, `cluster_subscription_gateway_lag_disconnects_total` | None beyond constants; deliberately no stream/partition/subscriber identity | [`ClusterSubscriptionMetrics`][engine-metrics] |
| Gauge | `mv_bytes_stored`, `pipeline_watermark`, `checkpoint_epoch`, `checkpoint_size_bytes`, `temporal_filter_buffered`, `placement_blast_radius_ratio` | None beyond constants | [`EngineMetrics`][engine-metrics]; the placement gauge now lives in the cluster-only `PlacementMetrics` |
| Cluster subscription gauge | `cluster_subscription_active_readers`, `cluster_subscription_pending_bytes`, `cluster_subscription_retained_bytes`, `cluster_subscription_orphan_bytes` | None beyond constants | [`ClusterSubscriptionMetrics`][engine-metrics] |
| Gauge vec | `source_watermark_ms`, `source_idle` | `source` | [`EngineMetrics`][engine-metrics] |
| Gauge vec | `stream_watermark_ms`, `input_buf_bytes` | `stream` | [`EngineMetrics`][engine-metrics] |
| Gauge vec | `managed_state_accounted_bytes` | `operator`, `phase` (`live`, `prepared`, `retired`) | [`EngineMetrics`][engine-metrics] |
| Gauge vec | `lookup_in_flight_rows` | `table` | [`EngineMetrics`][engine-metrics] |
| Gauge vec | `placement_vnodes_per_domain` | `domain` | [`PlacementMetrics`][engine-metrics] (cluster feature; unchanged name/labels) |
| Gauge | `placement_owned_vnodes`: vnodes owned by this process | None beyond constants | [`PlacementMetrics`][engine-metrics], [`placement_metrics::publish`][placement-metrics] |
| Gauge | `source_queue_reserved_bytes`: connector FIFO byte reservations, including parked messages; bounded by `server.source_queue_max_bytes`. **New:** `source_queue_messages` | None beyond constants | [`flow_metrics.rs`][source-queue-metrics] |
| Counter vec (**new**) | `source_queue_wait_seconds_total` (time each source waited for FIFO bytes or a slot) | `source` | [`flow_metrics.rs`][source-queue-metrics] |
| Counter vec (**new**) | `intake_paused_seconds_total` | `reason` (`fence`, `output`, `port_backpressure`) | [`flow_metrics.rs`][source-queue-metrics] |
| Counter vec (**new**) | `mv_reads_total` (ad-hoc view reads) | `level` | [`EngineMetrics`][engine-metrics] |
| Gauge (**new**) | `mv_committed_staleness_ms` (age of the newest checkpoint committed view reads observe) | None beyond constants | [`EngineMetrics`][engine-metrics] |
| Counter vec (**new**) | `mv_freshness_breaches_total` | `view` | [`EngineMetrics`][engine-metrics] |
| Counter vec (**new**) | `mv_recency_probe_failures_total` | `source` | [`EngineMetrics`][engine-metrics] |
| Counter (**new**) | `mv_rows_below_horizon_total` (append-only view rows dropped behind the retention horizon) | None beyond constants | [`EngineMetrics`][engine-metrics] |
| Histogram (**new**) | `mv_committed_read_age_seconds`, `mv_recent_read_wait_seconds`, `checkpoint_shuffle_flush_waves` | `le` | [`EngineMetrics`][engine-metrics] |
| Gauge (**new**) | `managed_state_budget_ratio` (1 halts the pipeline) | None beyond constants | [`FlowMetrics`][flow-metrics] |
| Gauge vec (**new**) | `memory_budget_bytes` | `area` | [`FlowMetrics`][flow-metrics] |
| Gauge vec (**new**) | `vnode_state_bytes_max`, `vnode_state_bytes_mean`, `vnode_groups_max`, `vnode_hottest` (this node's vnodes) | `operator` | [`FlowMetrics`][flow-metrics] |
| Counter vec (**new**, cluster) | `shuffle_sent_bytes_total`, `shuffle_sent_rows_total`, `shuffle_send_wait_seconds_total` | `peer` | [`ShuffleFlowMetrics`][shuffle-metrics] |
| Gauge vec (**new**, cluster) | `shuffle_budget_used_bytes` (of the node's 128 MiB shuffle budget) | `direction` | [`ShuffleFlowMetrics`][shuffle-metrics] |
| Counter vec (**new**, cluster) | `aggregate_shuffle_rows_total` | `operator`, `form` | [`FlowMetrics`][flow-metrics] |
| Counter vec | `laminar_schema_resolution_total`, scraped as `laminardb_laminar_schema_resolution_total` | `direction` (`source`, `sink`, `reference`, `lookup`), `outcome` (`success`, `failure`, `cancelled`) | [`ResolutionMetrics`][schema-resolution-metrics] |
| Gauge vec | `laminar_schema_resolution_active`, double-prefixed as above | `direction` | [`ResolutionMetrics`][schema-resolution-metrics] |
| Histogram vec | `laminar_schema_resolution_seconds`, double-prefixed as above; buckets 1 ms–30 s | `direction`, plus `le` | [`ResolutionMetrics`][schema-resolution-metrics] |
| Histogram | `cycle_duration_seconds`, `cycle_execute_duration_seconds`, `cycle_output_store_duration_seconds`, `cycle_sink_enqueue_duration_seconds`, `checkpoint_duration_seconds`, `checkpoint_state_capture_duration_seconds`, `checkpoint_pipeline_stall_duration_seconds`, `checkpoint_barrier_local_duration_seconds`, `checkpoint_aligned_resume_wait_seconds`, `sink_precommit_duration_seconds` | `le` on buckets | [`EngineMetrics`][engine-metrics] |
| Histogram vec | `operator_process_duration_seconds` | `operator`, `mode`, plus `le` on buckets | [`EngineMetrics`][engine-metrics] |
| Cluster subscription histogram | `cluster_subscription_checkpoint_prepare_seconds`, `cluster_subscription_commit_visibility_seconds`, `cluster_subscription_gateway_manifest_refresh_seconds` | `le` on buckets; exponential 1 ms through 131.072 s plus `+Inf` | [`ClusterSubscriptionMetrics`, `register_subscription_histogram`][engine-metrics] |
| Server counter | `reload_total` | None beyond constants | [`ServerMetrics`][server-metrics] |
| Server gauge | `uptime_seconds`, `ws_connections` | None beyond constants | [`ServerMetrics`][server-metrics] |
| Linux process counter | `process_cpu_seconds_total` | None beyond constants | [`ProcessCollector` registration][server-metrics], [`prometheus 0.14 source`][prometheus-process] |
| Linux process gauge | `process_open_fds`, `process_max_fds`, `process_virtual_memory_bytes`, `process_resident_memory_bytes`, `process_start_time_seconds`, `process_threads` | None beyond constants | [`ProcessCollector` registration][server-metrics], [`prometheus 0.14 source`][prometheus-process] |

### Connector families

These families appear only when the corresponding connector metrics object is instantiated and successfully registered. The older families have no connector-name/topic/subject variable label; only the registry's constant `instance` and `pipeline` labels apply. The Kafka progress families and the **new** RabbitMQ, IBM MQ, FIX and FpML families carry a constant `source` or `sink` label with the relation name, one series per instance. Rows marked **new** were added after the 0.32 review.

| Type | Names after `laminardb_` prefix | Source file and Rust type |
| --- | --- | --- |
| Counter | `kafka_source_records_polled_total`, `kafka_source_bytes_polled_total`, `kafka_source_errors_total`, `kafka_source_batches_polled_total`, `kafka_source_commits_total`, `kafka_source_commit_failures_total`, `kafka_source_rebalances_total`, `kafka_source_sr_discovery_successes_total`, `kafka_source_sr_discovery_failures_total`, `kafka_source_sr_discovery_timeouts_total` | [`KafkaSourceMetrics`][kafka-metrics] |
| Counter | `kafka_source_schema_cache_hits_total`, `kafka_source_schema_cache_misses_total`, `kafka_source_schema_fetch_failures_total`, `kafka_source_schema_fetch_microseconds_total` (cumulative µs, not a histogram) | [`KafkaSourceMetrics`][kafka-metrics] |
| Gauge | `kafka_source_schema_unresolved_records` | [`KafkaSourceMetrics`][kafka-metrics] |
| Gauge vec | `kafka_source_reader_lag_offsets`, `kafka_source_lag_sample_available`, `kafka_source_lag_sample_timestamp_seconds` with constant label `source` (the `laminar.source.name`) and variable `topic`, `partition`; `kafka_source_last_batch_timestamp_seconds` with constant `source` only. Reader lag is broker high watermark minus the next reader offset, sampled every 10 s; the series is removed while unavailable. Registered only for named sources and unregistered on drop. | [`ProgressMetrics`][kafka-progress] |
| Counter | `kafka_sink_records_written_total`, `kafka_sink_bytes_written_total`, `kafka_sink_errors_total`, `kafka_sink_dlq_records_total`, `kafka_sink_serialization_errors_total`, `kafka_sink_produce_latency_sum_us`, `kafka_sink_produce_latency_count` | [`KafkaSinkMetrics`][kafka-sink-metrics] |
| Gauge | `kafka_sink_produce_latency_max_us` | [`KafkaSinkMetrics`][kafka-sink-metrics] |
| Counter | `nats_source_records_total`, `nats_source_bytes_total`, `nats_source_fetch_errors_total`, `nats_source_acks_total`, `nats_source_ack_errors_total`; `nats_sink_records_total`, `nats_sink_bytes_total`, `nats_sink_publish_errors_total`, `nats_sink_ack_errors_total`, `nats_sink_dedup_total` | [`NatsSourceMetrics`, `NatsSinkMetrics`][nats-metrics] |
| Gauge | `nats_source_pending_acks`, `nats_source_consumer_lag`, `nats_sink_pending_futures` | [`NatsSourceMetrics`, `NatsSinkMetrics`][nats-metrics] |
| Counter | `websocket_source_messages_received_total`, `websocket_source_bytes_received_total`, `websocket_source_reconnect_total`, `websocket_source_parse_errors_total`, `websocket_source_backpressure_drops_total`; `websocket_sink_messages_sent_total`, `websocket_sink_messages_dropped_slow_client_total`, `websocket_sink_delivery_failures_total`, `websocket_sink_bytes_sent_total`, `websocket_sink_client_disconnects_total`, `websocket_sink_ping_timeouts_total` | [`WebSocketSourceMetrics`][ws-source-metrics], [`WebSocketSinkMetrics`][ws-sink-metrics] |
| Gauge | `websocket_sink_connected_clients` | [`WebSocketSinkMetrics`][ws-sink-metrics] |
| Counter | `postgres_cdc_events_received_total`, `postgres_cdc_bytes_received_total`, `postgres_cdc_batches_produced_total`, `postgres_cdc_inserts_total`, `postgres_cdc_updates_total`, `postgres_cdc_deletes_total`, `postgres_cdc_transactions_total` | [`PostgresCdcMetrics`][postgres-cdc-metrics] |
| Gauge | `postgres_cdc_confirmed_flush_lsn`, `postgres_cdc_replication_lag_bytes` | [`PostgresCdcMetrics`][postgres-cdc-metrics] |
| Counter | `postgres_cdc_snapshot_rows_total` (rows emitted by the chunked snapshot) | [`PostgresCdcMetrics`][postgres-cdc-metrics] |
| Gauge | `postgres_cdc_orphaned_slots` (inactive slots of other claims under the `slot.name` prefix) | [`PostgresCdcMetrics`][postgres-cdc-metrics] |
| Counter | `postgres_sink_records_written_total`, `postgres_sink_bytes_written_total`, `postgres_sink_errors_total`, `postgres_sink_batches_flushed_total`, `postgres_sink_copy_operations_total`, `postgres_sink_upsert_operations_total`, `postgres_sink_changelog_deletes_total` | [`PostgresSinkMetrics`][postgres-sink-metrics] |
| Counter | `mongodb_cdc_events_received_total`, `mongodb_cdc_bytes_received_total`, `mongodb_cdc_errors_total`, `mongodb_cdc_batches_produced_total`, `mongodb_cdc_inserts_total`, `mongodb_cdc_updates_total`, `mongodb_cdc_replaces_total`, `mongodb_cdc_deletes_total`, `mongodb_cdc_lifecycle_events_total`, `mongodb_cdc_reconnects_total`; `mongodb_sink_records_written_total`, `mongodb_sink_bytes_written_total`, `mongodb_sink_errors_total`, `mongodb_sink_batches_flushed_total`, `mongodb_sink_bulk_writes_total`, `mongodb_sink_inserts_total`, `mongodb_sink_upserts_total`, `mongodb_sink_deletes_total` | [`MongoDbCdcMetrics`, `MongoDbSinkMetrics`][mongodb-metrics] |
| Counter | `mongodb_cdc_metadata_events_skipped_total`, `mongodb_cdc_snapshot_documents_total`; `mongodb_cdc_lifecycle_events_total` now also counts collection-metadata and unrecognized events | [`MongoDbCdcMetrics`][mongodb-metrics] |
| Gauge | `mongodb_cdc_snapshot_in_progress` (1 while the initial copy is emitted) | [`MongoDbCdcMetrics`][mongodb-metrics] |
| Gauge | `iceberg_sink_buffered_rows`, `iceberg_sink_buffered_bytes`, `iceberg_sink_active_partition_writers`, `iceberg_sink_pending_artifact_paths`, `iceberg_sink_committed_checkpoint`, `iceberg_sink_last_successful_commit_timestamp_seconds` | [`IcebergMetrics`][iceberg-metrics] |
| Counter | `iceberg_sink_data_files_written_total`, `iceberg_sink_small_files_written_total`, `iceberg_sink_commit_conflicts_total`, `iceberg_sink_commit_retries_total`, `iceberg_sink_unknown_outcomes_total`, `iceberg_sink_artifact_delete_successes_total`, `iceberg_sink_artifact_cleanup_failures_total`, `iceberg_sink_credential_refresh_failures_total` | [`IcebergMetrics`][iceberg-metrics] |
| Histogram | `iceberg_sink_file_size_bytes`, `iceberg_sink_file_rows`, `iceberg_sink_pre_commit_duration_seconds`, `iceberg_sink_publication_duration_seconds`, `iceberg_sink_reconciliation_duration_seconds` | [`IcebergMetrics`][iceberg-metrics] |
| Gauge | `iceberg_source_current_snapshot_id`, `iceberg_source_processed_snapshot_id`, `iceberg_source_snapshot_lag`, `iceberg_source_sequence_lag`, `iceberg_source_snapshot_count`, `iceberg_source_data_file_count` and `iceberg_source_delete_file_count` (−1 when unavailable), `iceberg_source_delete_to_data_file_ratio` (may be NaN/+Inf) | [`IcebergSourceMetrics`][iceberg-source-metrics] |
| Counter | `iceberg_source_planned_files_total`, `iceberg_source_planned_manifests_total`, `iceberg_source_read_files_total`, `iceberg_source_read_rows_total`, `iceberg_source_read_arrow_bytes_total`, `iceberg_source_read_storage_bytes_total`, `iceberg_source_credential_refresh_failures_total` | [`IcebergSourceMetrics`][iceberg-source-metrics] |
| Histogram | `iceberg_source_poll_duration_seconds`, `iceberg_source_planning_duration_seconds`, `iceberg_source_read_duration_seconds` | [`IcebergSourceMetrics`][iceberg-source-metrics] |
| Counter | `lakehouse_sink_rows_flushed_total`, `lakehouse_sink_bytes_written_total`, `lakehouse_sink_flush_count_total`, `lakehouse_sink_commits_total`, `lakehouse_sink_errors_total`, `lakehouse_sink_epochs_rolled_back_total`, `lakehouse_sink_changelog_deletes_total`; `delta_sink_merge_operations_total`, `delta_sink_collapse_rows_in_total`, `delta_sink_collapse_upserts_out_total`, `delta_sink_collapse_deletes_out_total` | [`LakehouseSinkMetrics`][lakehouse-metrics], [`DeltaLakeSinkMetrics`][delta-metrics] |
| Gauge | `delta_sink_last_version` | [`DeltaLakeSinkMetrics`][delta-metrics] |
| Histogram | `delta_sink_flush_duration_seconds`, `delta_sink_collapse_duration_seconds` | [`DeltaLakeSinkMetrics`][delta-metrics] |
| Counter (**new**, `source`) | `rabbitmq_source_messages_total`, `rabbitmq_source_bytes_total`, `rabbitmq_source_rows_total`, `rabbitmq_source_redelivered_total`, `rabbitmq_source_acked_total`, `rabbitmq_source_rejected_total`; gauge `rabbitmq_source_unacked` | [`rabbitmq/metrics.rs`][rabbitmq-metrics] |
| Counter (**new**, `sink`) | `rabbitmq_sink_published_total`, `rabbitmq_sink_bytes_total`, `rabbitmq_sink_confirmed_total`, `rabbitmq_sink_nacked_total`, `rabbitmq_sink_returned_total`, `rabbitmq_sink_ambiguous_total`; gauges `rabbitmq_sink_pending_confirms`, `rabbitmq_sink_pending_bytes` | [`rabbitmq/metrics.rs`][rabbitmq-metrics] |
| Counter (**new**, `source`/`sink`) | `ibmmq_source_messages_total`, `ibmmq_source_bytes_total`, `ibmmq_source_rows_total`, `ibmmq_source_redelivered_total`, `ibmmq_source_backout_moves_total`, `ibmmq_source_committed_total`; gauge `ibmmq_source_uncommitted`; `ibmmq_sink_put_total`, `ibmmq_sink_bytes_total`, `ibmmq_sink_commits_total`, `ibmmq_sink_backouts_total`, `ibmmq_sink_ambiguous_total` | [`ibmmq/metrics.rs`][ibmmq-metrics] |
| Gauge (**new**, `source`) | `fix_source_logged_on`, `fix_source_next_target_seq`, `fix_source_journal_retained_bytes`, `fix_source_journal_unread_records`, `fix_source_checkpoint_lag_records`, `fix_source_startup_replay_records`, `fix_source_journal_paused`, `fix_source_feed_incomplete` | [`fix/metrics.rs`][fix-metrics] |
| Counter (**new**, `source`) | `fix_source_messages_captured_total`, `fix_source_messages_excluded_total`, `fix_source_duplicates_total`, `fix_source_duplicates_unverified_total`, `fix_source_duplicate_conflicts_total`, `fix_source_rejects_sent_total`, `fix_source_gap_fill_seqs_total`, `fix_source_sequence_resets_total`, `fix_source_rows_emitted_total`, `fix_source_projection_errors_total` | [`fix/metrics.rs`][fix-metrics] |
| Counter / histogram (**new**, `source`) | `fpml_documents_accepted_total`, `fpml_documents_rejected_total{stage}` (`prescan`, `parse`, `schema`, `root`, `references`, `projection`, `worker`), `fpml_rows_total`, `fpml_document_bytes_total`, histogram `fpml_decode_seconds` | [`fpml/metrics.rs`][fpml-metrics] |

The registration helper ignores `AlreadyReg` for duplicate descriptors. Because the older connector families have no connector identity label, multiple same-type connector instances are not guaranteed to aggregate into one scrape family; later per-instance collectors can remain unregistered. The console therefore displays emitted samples but does not label them as complete per-connector totals. The labelled RabbitMQ, IBM MQ, FIX and FpML families register one set per instance through `LabelledFamilies` and are shown per relation. [`prom::RegHandle`, `LabelledFamilies`][connector-prom]

No family present at the 0.32 review was removed or renamed. No metrics are registered for topology-migration phases, Kafka exactly-once transactions, the Delta change-feed source, process functions, replay admission, state tiers, a restorable gate, vnode commit lag, named-consumer acknowledgement, or checkpoint history. The console does not synthesize them; topology progress comes from the operation status route instead. `/api/v1/cluster.subscription_output` mirrors a process-local subset of the cluster subscription gauges/counters and likewise is not cluster-wide health.

## Console changes for this review

- **Topology:** removes legacy adoption (panel, request type and route) and the `legacy_sealed` state; shows topology 1 as the sealed baseline and explains that a pre-versioning catalog must be recreated; accepts `CREATE`/`DROP MATERIALIZED VIEW` in the composer with local checks for `OR REPLACE` and drop-and-recreate; labels `seed_from_upstream_at_cut`; adds the **State across vnodes** panel (committed bytes per vnode, largest ÷ mean skew, live groups and the hottest vnode by applied rows, with hot-key guidance).
- **Cluster:** a coordinated-recovery banner when `/ready` reports the round; compatible-version check for `0.45.0`/`0.45.1`.
- **Worksheet:** read level (`latest` disabled in a cluster) and minimum epoch, the observed cut, `504`/`502` hints, one receipt for an atomic multi-statement migration, view subscriptions in both modes folded by `__weight` with a net-weight column, cluster view frame validation, `AS OF` disabled for local views, re-read and resubscribe actions.
- **Catalog:** view retention and freshness inputs with the engine's interval units; MV drops become migrations in a running cluster; connector notes rewritten from the delivery matrix, including RabbitMQ, IBM MQ, FIX, NATS replay, files and Iceberg splits, generator splits and cluster-rejected connectors.
- **Lineage:** materialized views and internal `$stage` nodes labelled, with an owner note for stages.
- **Connectors & CDC:** per-instance RabbitMQ, IBM MQ and FIX table, FpML decoding tiles, source admission waits and intake pauses.
- **Checkpoints:** committed view-read staleness, freshness breaches, reads by level and recent-read wait; managed-state budget ratio and per-node memory budgets.
- **Metrics:** constants and subsystem groups for every new family above.

### Carried forward from the 0.32 review

- A **Topology** tab with status, effect-free validation, atomic submission with identity reuse after `503`/`504`, durable phase tracking and ownership/rescale guidance; `202` SQL receipts in the worksheet and catalog; uncertain SQL identities recovered from error messages.
- A **Connectors & CDC** tab: relation-to-connector classification from stored DDL, CDC health, Kafka reader lag per partition, Iceberg/Delta/database sink health, schema resolution and source admission.
- Quoted hyphenated connector identifiers, runtime-owned option filtering, capability-driven `FORMAT` and column rules, `PRIMARY KEY` and free-form options, CDC requirement checks, per-direction connector options, `DESCRIBE` schema bindings and read-only process functions.

### Carried forward from the 0.30 review

The pre-0.30 console was not a safe description of this contract. The 0.30 review changed it as follows:

- Uses port 8080, the current server default, rather than README port 8000.
- Removes the nonexistent `/api/v1/queries` dependency and static connector capability claims.
- Handles `Stopped` as a reachable `503 /health`, distinguishes readiness, and probes a protected route so a wrong token cannot appear connected.
- Sends no bearer token to public probes, keeps the console token in session storage, migrates/removes the old persistent token, validates base URLs, and uses query-token auth only for WebSocket upgrades.
- Parses exact integers losslessly; cluster IDs, assignment versions, checkpoint fields, SQL integer/decimal cells, and subscription cursors are not rounded by JavaScript.
- Uses the returned assignment map and ABI instead of assuming 256 vnodes; renders the actual five node lifecycle states and exact assignment participant/drain fields; removes Raft/partition-lease inventions.
- Makes pipeline cluster fan-out limitations explicit and requires confirmation for lifecycle mutations.
- Replaces the old WebSocket request/response assumptions with the server's one-target-per-socket, server-only application protocol; validates all four outbound frames, bounds retained UI rows, and resumes only after explicit operator action from a progress epoch.
- Enables checkpoint-committed cluster subscriptions for stream targets (cluster views followed in this 0.45 review). Durable replay deduplication uses generation/partition/partition-sequence/row-offset identity, the result view exposes partition metadata, and the UI explicitly rejects any inference of cross-partition order.
- Separates HTTP SQL from WebSocket subscriptions and changes local versus cluster tail/replay guidance instead of treating them as one storage model.
- Treats checkpoint status as one current row, handles structured checkpoint failures, uses real checkpoint/state metrics, and documents automatic rather than manual restore.
- Drives connector choices from `/api/v1/connectors`, redacts secret-looking connector properties and SQL in display surfaces, and avoids claiming delivery guarantees the endpoint does not carry.
- Uses only registered metric names, tolerates valid Prometheus non-finite values without charting them, and keeps raw metric discovery available.
- Adds keyboard/focus-safe dialogs, semantic tables/status regions, visible focus, reduced motion, responsive layout, accessible chart summaries, automated protocol fixtures, and axe smoke tests.

## Differences from the latest changelog

The changelog's `[0.45.1]` section carries everything since 0.40.2 because the 0.45.0 release did not complete; `[0.40.2]` and `[0.33.0]` cover the rest of this delta. It describes the connector admission changes (CDC, Delta, Iceberg, files, NATS, generator, RabbitMQ and IBM MQ in cluster mode; cluster exactly-once Kafka), the new RabbitMQ, IBM MQ, FIX and FpML features, interval-join and window changes, and the same-version peer rule. It does not describe the HTTP route changes (adoption removed, `vnodes/load`, `checkpoint/expedite`), the `read_level`/`min_epoch` request fields and cut response, atomic multi-statement SQL migrations, materialized-view migrations, view subscription frames, coordinated-recovery serving, or the new metric families; those are taken from the pinned code, `docs/SQL_REFERENCE.md` and `docs/DELIVERY_GUARANTEES.md`. Its `0.33.0` statement that cluster mode rejects RabbitMQ and IBM MQ sources was superseded in `0.45.1`. [`CHANGELOG.md`][changelog]

## Verification gaps and unsupported boundaries

- Verified against a running `laminardb/laminardb-server:0.45.0` single-node image: `/health` version, the committed read cut and `504`, `min_epoch` validation, local view subscription frames (snapshot then changes with `__weight`, and the shared `log_sequence`/`row_offset` of the snapshot and first change), append-only view rows, `AS OF EPOCH` rejection for a local view, the lineage graph and streams lists, `SHOW STREAMS`, the connector catalog, the adopt route's `404`, `RESTORE FROM CHECKPOINT` still unsupported, and the new metric families a single-node default build exports (view reads, budgets, `vnode_*` gauges, source admission). Shuffle-flow and per-instance connector families were not seen live.
- Not run: a multi-node cluster, a live topology migration (including MV migrations and atomic scripts), cluster view subscription frames, `/cluster/vnodes/load`, a coordinated-recovery round, and the RabbitMQ, IBM MQ, FIX and FpML connectors (absent from the Docker image). Those were traced through the production implementation and its tests; the console's fixtures are derived from those types and engine test fixtures.
- Topology activation evidence is per process, so `locally_active_version` describes only the node the console is connected to. The vnode load report's live columns are the answering node's own sample.
- Kafka reader lag and the RabbitMQ, IBM MQ, FIX and FpML families are per instance. Other connector families are process-wide and unlabelled; a second same-type connector on one node is not exported.
- The console cannot verify a server's commit SHA because the server exposes only the semantic version. Artifact/deployment attestation remains an operator responsibility.
- Feature-reduced or custom-connector server builds can return a different connector catalog and metric set. The UI renders discovery dynamically; its delivery notes restate the engine matrix and cannot describe custom connectors.
- Cluster diagnostics are intentionally not rendered or stored by this browser console: they sit outside console CORS, may use a separate high-sensitivity token, and expose process authority evidence.
- Pgwire was reviewed for the cross-transport resumption question but is not exercised by a browser SPA.
- Browser WebSocket APIs do not reveal failed-upgrade bodies/status, so detailed `400`/`404`/`409`/`410`/`500`/`503` diagnostics (including the local view `AS OF` rejection) require server logs or a non-browser client.
- Cluster stream subscriptions remain limited to named non-windowed managed keyed aggregate streams. Live relay, durable named-consumer acknowledgement, emitted/accepted resume tokens, and global total order are unsupported and are not emulated by the console.
- Manual `RESTORE FROM CHECKPOINT` (still `[LDB-0005] Unsupported` on 0.45.0), live single-node source/sink/table topology DDL, cluster migration of tables/lookups, replacing a view in a migration, a rescale or load-based placement API, a topology operation list endpoint, delivery-contract discovery through REST, checkpoint history, and state-tier metrics remain unsupported.

## Test pin

The UI protocol fixture suites include the exact `main` SHA in their suite identity and test lossless REST integers, cluster subscription health, exact assignment ABI fields, topology status/receipt/phase/abort normalization (including the removed `legacy_sealed` state and the `seed_from_upstream_at_cut` initialization), exact deny-unknown-fields request bodies, read-level request bodies and the committed read cut, the vnode load report, uncertain-identity recovery, schema capabilities and process functions, standalone and cluster WebSocket stream and view frames, the view row fold over real 0.45.0 frames, durable row identity, partial-metadata rejection, `u64`/partition bounds, cluster worksheet admission/rendering, Prometheus discovery and connector-family grouping, per-instance connector health, connector notes against the delivery matrix, connector-identifier quoting, runtime-owned option filtering, migration statement checks, view retention/freshness validation, stored-DDL classification, SQL generation/redaction, focus restoration, and axe smoke checks. The constant in `src/contract.ts`, this document, and those fixtures must change together for the next review.

[root-cargo]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/Cargo.toml
[cargo-lock]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/Cargo.lock
[server-cargo]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/Cargo.toml
[db-cargo]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/Cargo.toml
[router]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/router.rs
[auth]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/auth.rs
[ops]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/ops.rs
[catalog-http]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/catalog.rs
[checkpoints-http]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/checkpoints.rs
[cluster-admin]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/cluster_admin.rs
[cluster-evidence]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/cluster_evidence.rs
[http-state]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/state.rs
[ws]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/ws.rs
[json-encoding]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/json_encoding.rs
[reload]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/reload/mod.rs
[server-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/metrics.rs
[server-config]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/config/mod.rs
[config-validation]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/config/validation.rs
[server-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/server/mod.rs
[pgwire-subscription]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/pgwire/subscription.rs
[pgwire-dispatch]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/pgwire/dispatch.rs
[pgwire-tests]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/pgwire/integration_tests.rs
[pgwire-cursor]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/pgwire/cursor.rs
[handles]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/handle.rs
[execute-result]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/handle.rs
[db-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/db/mod.rs
[db-config]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/config.rs
[db-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/metrics.rs
[engine-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/engine_metrics.rs
[show-commands]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/show_commands.rs
[catalog-ddl]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/ddl/catalog.rs
[source-sink-ddl]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/ddl/source_sink.rs
[stream-ddl]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/ddl/stream.rs
[mv-ddl]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/ddl/materialized_view.rs
[cluster-checks]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/ddl/cluster_checks.rs
[subscription-registry]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/registry/mod.rs
[subscription-portal]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/portal/mod.rs
[cluster-subscription-db]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/db/cluster_subscription.rs
[subscription-distribution]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/distribution.rs
[subscription-error]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/error.rs
[subscription-identity]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/checkpoint/subscription/identity.rs
[subscription-manifest]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/checkpoint/subscription/manifest.rs
[cluster-reader]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/cluster/reader/mod.rs
[cluster-gateway]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/cluster/reader/gateway.rs
[checkpoint-subscription-output]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/checkpoint_coordinator/subscription_output.rs
[error-codes]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/error_codes/mod.rs
[checkpoint-timing]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/checkpoint_timing/mod.rs
[checkpoint-coordinator]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/checkpoint_coordinator/mod.rs
[source-admission]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/pipeline_lifecycle/source_admission.rs
[sink-admission]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/pipeline_lifecycle/sink_admission.rs
[connector-admission-tests]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/pipeline_lifecycle/connector_admission_tests.rs
[authority-evidence]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/controller/mod.rs
[discovery]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/discovery/mod.rs
[assignment-snapshot]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/snapshot/model.rs
[checkpoint-assignment]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/checkpoint/assignment/mod.rs
[vnode]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/state/vnode/mod.rs
[sql-parser]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/parser/mod.rs
[sql-statements]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/parser/statements/mod.rs
[source-parser]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/parser/source_parser/mod.rs
[sink-parser]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/parser/sink_parser.rs
[emit-parser]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/parser/emit_parser.rs
[subscribe-parser]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/parser/subscribe_parser.rs
[ai-udf]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-sql/src/datafusion/ai_udf.rs
[connector-config]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/config.rs
[connector-registry]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/registry.rs
[connector-prom]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/prom/mod.rs
[generator]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/generator/mod.rs
[kafka-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/kafka/mod.rs
[postgres-cdc]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/postgres/cdc/mod.rs
[postgres-sink]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/postgres/sink/mod.rs
[lakehouse-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/lakehouse/mod.rs
[websocket-connector]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/websocket/mod.rs
[mongodb-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/mongodb/mod.rs
[files-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/files/mod.rs
[otel-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/otel/mod.rs
[nats-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/nats/mod.rs
[kafka-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/kafka/metrics.rs
[kafka-sink-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/kafka/sink_metrics/mod.rs
[nats-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/nats/metrics/mod.rs
[ws-source-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/websocket/metrics/mod.rs
[ws-sink-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/websocket/sink_metrics/mod.rs
[postgres-cdc-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/postgres/cdc/metrics/mod.rs
[postgres-sink-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/postgres/sink_metrics/mod.rs
[mongodb-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/mongodb/metrics/mod.rs
[lakehouse-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/lakehouse/metrics.rs
[delta-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/lakehouse/delta_metrics/mod.rs
[prometheus-process]: https://docs.rs/prometheus/0.14.0/src/prometheus/process_collector.rs.html
[changelog]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/CHANGELOG.md
[process-functions-http]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/process_functions.rs
[topology-http]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/topology.rs
[topology-submission-http]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/src/http/topology_submission.rs
[db-topology]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/db/topology/mod.rs
[db-topology-submission]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/db/topology/submission.rs
[db-topology-planning]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/db/topology/planning.rs
[topology-catalog-changes]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/db/topology/catalog_changes.rs
[recovery-topology]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/coordinated_recovery/topology.rs
[db-error]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/error.rs
[core-topology]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/topology/mod.rs
[topology-admission]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/topology/admission.rs
[topology-commit]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/topology/commit.rs
[topology-activation]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/topology/activation.rs
[topology-compatibility]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/topology/compatibility.rs
[topology-admission-lease]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/leader_lease/topology_admission/mod.rs
[catalog-manifest]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/cluster/control/catalog_manifest/mod.rs
[server-readme]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-server/README.md
[placement-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/rebalance/placement_metrics.rs
[source-queue-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/pipeline/streaming_coordinator/flow_metrics.rs
[schema-resolution-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/schema/resolution_metrics.rs
[schema-resolution]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/schema/resolution.rs
[schema-resolution-doc]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/SCHEMA_RESOLUTION.md
[sql-reference]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/SQL_REFERENCE.md
[connectors-readme]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/README.md
[connector-manager]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/connector_manager/mod.rs
[kafka-progress]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/kafka/source/progress/mod.rs
[iceberg-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/lakehouse/iceberg/metrics.rs
[iceberg-source-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/lakehouse/iceberg_source/metrics.rs
[core-catalog]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-core/src/catalog/mod.rs
[vnode-load]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/vnode_load.rs
[flow-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/flow_metrics/mod.rs
[shuffle-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/flow_metrics/shuffle.rs
[cluster-view-reader]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-db/src/subscription/cluster/reader/view.rs
[delivery-guarantees]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/DELIVERY_GUARANTEES.md
[rabbitmq-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/rabbitmq/mod.rs
[rabbitmq-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/rabbitmq/metrics.rs
[rabbitmq-doc]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/RABBITMQ.md
[ibmmq-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/ibmmq/mod.rs
[ibmmq-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/ibmmq/metrics.rs
[ibmmq-doc]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/IBMMQ.md
[fix-mod]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/fix/mod.rs
[fix-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/fix/metrics.rs
[fix-doc]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/FIX_SOURCE.md
[fpml-metrics]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/crates/laminar-connectors/src/fpml/metrics.rs
[fpml-doc]: https://github.com/laminardb/laminardb/blob/37dec28ffce997b159000a8aaf0a684251cf78a1/docs/FPML_SOURCE.md
