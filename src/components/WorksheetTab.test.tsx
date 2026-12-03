// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api')>();
  return {
    ...original,
    api: {
      ...original.api,
      // 0.45 lists every materialized view among the streams too.
      listStreams: vi.fn().mockResolvedValue([
        { name: 'positions', sql: 'SELECT account_id, SUM(pnl) FROM trades GROUP BY account_id' },
        { name: 'position_snapshot', sql: 'SELECT * FROM positions' },
      ]),
      listMvs: vi.fn().mockResolvedValue([{
        name: 'position_snapshot', sql: 'SELECT * FROM positions', state: 'ready',
      }]),
      getClusterStatus: vi.fn().mockResolvedValue({
        mode: 'cluster',
        node_id: 'node-a',
        pipeline_state: 'Running',
        subscription_output: {
          active_readers: '0', pending_bytes: '0', retained_bytes: '0', orphan_bytes: '0',
          open_failures: '0', segment_write_failures: '0', manifest_failures: '0',
          integrity_failures: '0', stale_writer_rejections: '0', sequence_gaps: '0',
          lag_disconnects: '0',
        },
      }),
      getSubscriptionUrl: vi.fn().mockReturnValue('ws://db.example.test/ws/positions'),
      executeSql: vi.fn(),
    },
  };
});

import { ApiError, api } from '../api';
import WorksheetTab from './WorksheetTab';

const ENGINE_SHA = '37dec28ffce997b159000a8aaf0a684251cf78a1';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  send = vi.fn();

  constructor(url: string | URL) {
    this.url = String(url);
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  message(data: string) {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close'));
  }
}

afterEach(() => {
  cleanup();
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
  vi.mocked(api.getSubscriptionUrl).mockClear();
});

function viewRows(): string[][] {
  const table = screen.getByRole('table', { name: /Captured rows from position_snapshot/ });
  return Array.from(table.querySelectorAll('tbody tr')).map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent ?? ''));
}

describe(`cluster subscription worksheet at engine ${ENGINE_SHA}`, () => {
  it('opens an admitted cluster stream and renders durable partition metadata', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    render(<WorksheetTab />);

    const target = await screen.findByLabelText('Target');
    await waitFor(() => expect(target).toHaveValue('positions'));
    expect(screen.getByText(/Cluster subscriptions deliver checkpoint-committed output/)).toBeInTheDocument();
    // The view is listed once, as a view, and is subscribable in a cluster.
    expect(screen.getAllByRole('option', { name: /position_snapshot/ }).map((option) => option.textContent))
      .toEqual(['position_snapshot · materialized view']);
    expect(screen.getByRole('option', { name: /position_snapshot/ })).toBeEnabled();

    const start = screen.getByRole('button', { name: 'Attach live tail' });
    expect(start).toBeEnabled();
    fireEvent.click(start);
    expect(api.getSubscriptionUrl).toHaveBeenCalledWith('positions', undefined);
    expect(FakeWebSocket.instances).toHaveLength(1);

    const socket = FakeWebSocket.instances[0];
    act(() => socket.open());
    const generation = '07'.repeat(32);
    act(() => socket.message(JSON.stringify({
      type: 'data', subscription_id: 'positions', data: [{ account_id: '7', total_pnl: '125' }],
      sequence: '0', log_sequence: '0', row_offset: '0', row_count: '1',
      stream_generation: generation, partition: '3', partition_sequence: '9', committed_epoch: '12',
    })));
    act(() => socket.message(JSON.stringify({
      type: 'progress', subscription_id: 'positions', sequence: '1', epoch: '12',
      checkpoint_id: '12', log_sequence: '1', through_log_sequence: '1',
      stream_generation: generation,
    })));

    expect(screen.getByRole('columnheader', { name: 'Partition' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Partition sequence' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Committed epoch' })).toBeInTheDocument();
    expect(screen.getByText('committed epoch 12 · checkpoint 12')).toBeInTheDocument();
    expect(screen.getByText(/generation 070707070707/)).toBeInTheDocument();
    expect(socket.send).not.toHaveBeenCalled();
  });

  it('folds a cluster view from its committed snapshot and later changes', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    render(<WorksheetTab />);
    const target = await screen.findByLabelText('Target');
    await waitFor(() => expect(target).toHaveValue('positions'));
    fireEvent.change(target, { target: { value: 'position_snapshot' } });
    fireEvent.change(screen.getByLabelText(/AS OF epoch/), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe to view' }));
    expect(api.getSubscriptionUrl).toHaveBeenCalledWith('position_snapshot', '12');

    const socket = FakeWebSocket.instances[0];
    act(() => socket.open());
    expect(screen.getByText(/Reading the view’s rows at committed epoch 12/)).toBeInTheDocument();
    act(() => socket.message(JSON.stringify({
      type: 'data', subscription_id: 'position_snapshot', sequence: '0', log_sequence: '0', row_offset: '0', row_count: '2',
      data: [{ account_id: '7', qty: '3', __weight: '1' }, { account_id: '9', qty: '1', __weight: '1' }],
      committed_epoch: '12', snapshot: true,
    })));
    act(() => socket.message(JSON.stringify({
      type: 'progress', subscription_id: 'position_snapshot', sequence: '1', epoch: '12',
      checkpoint_id: '12', log_sequence: '1', through_log_sequence: '1',
    })));
    act(() => socket.message(JSON.stringify({
      type: 'data', subscription_id: 'position_snapshot', sequence: '2', log_sequence: '0', row_offset: '0', row_count: '2',
      data: [{ account_id: '7', qty: '3', __weight: '-1' }, { account_id: '7', qty: '5', __weight: '1' }],
      committed_epoch: '13', snapshot: false,
    })));

    expect(viewRows()).toEqual([['9', '1'], ['7', '5']]);
    expect(screen.getByText('latest data epoch 13')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear captured subscription rows' })).toBeDisabled();

    // A dropped connection rereads the view's rows at the last committed progress epoch.
    act(() => socket.close());
    fireEvent.click(screen.getByRole('button', { name: 'Reread at epoch 12' }));
    expect(api.getSubscriptionUrl).toHaveBeenLastCalledWith('position_snapshot', '12');
    const reread = FakeWebSocket.instances[1];
    act(() => reread.open());
    expect(screen.getByText('No subscription rows captured.')).toBeInTheDocument();

    // A view frame without its committed cut metadata is a protocol error in a cluster.
    act(() => reread.message(JSON.stringify({
      type: 'data', subscription_id: 'position_snapshot', sequence: '0', log_sequence: '0', row_offset: '0', row_count: '1',
      data: [{ account_id: '1', qty: '1', __weight: '1' }],
    })));
    expect(screen.getByText(/omitted committed_epoch and snapshot/)).toBeInTheDocument();
  });

  it('keeps single-node view change rows that share the snapshot log position and refuses AS OF', async () => {
    vi.mocked(api.getClusterStatus).mockRejectedValueOnce(new ApiError(404, 'Not Found', 'cluster endpoints are only available in cluster mode'));
    vi.stubGlobal('WebSocket', FakeWebSocket);
    render(<WorksheetTab />);
    const target = await screen.findByLabelText('Target');
    await waitFor(() => expect(target).toHaveValue('positions'));
    fireEvent.change(target, { target: { value: 'position_snapshot' } });
    expect(screen.getByLabelText(/AS OF epoch/)).toBeDisabled();
    expect(screen.getByText(/server refuses AS OF/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe to view' }));
    expect(api.getSubscriptionUrl).toHaveBeenCalledWith('position_snapshot', undefined);

    const socket = FakeWebSocket.instances[0];
    act(() => socket.open());
    // Frames captured from a 0.45.0 server: snapshot and first change both start at 37:0.
    act(() => socket.message('{"type":"data","subscription_id":"position_snapshot","data":[{"bucket":"1","n":"1027","__weight":"1"},{"bucket":"0","n":"1028","__weight":"1"}],"sequence":"0","log_sequence":"37","row_offset":"0","row_count":"2"}'));
    act(() => socket.message('{"type":"data","subscription_id":"position_snapshot","data":[{"bucket":"1","n":"1027","__weight":"-1"},{"bucket":"1","n":"1028","__weight":"1"}],"sequence":"1","log_sequence":"37","row_offset":"0","row_count":"2"}'));
    expect(viewRows()).toEqual([['0', '1028'], ['1', '1028']]);
    expect(screen.queryByText(/replay duplicate/)).not.toBeInTheDocument();

    // A reconnect re-sends the snapshot, so the fold starts again.
    act(() => socket.close());
    fireEvent.click(screen.getByRole('button', { name: 'Resubscribe to view' }));
    const reconnect = FakeWebSocket.instances[1];
    act(() => reconnect.open());
    act(() => reconnect.message('{"type":"data","subscription_id":"position_snapshot","data":[{"bucket":"0","n":"1030","__weight":"1"}],"sequence":"0","log_sequence":"50","row_offset":"0","row_count":"1"}'));
    expect(viewRows()).toEqual([['0', '1030']]);
  });

  it('sends the read level with a lossless minimum epoch and shows the committed cut', async () => {
    vi.mocked(api.executeSql).mockResolvedValueOnce({
      result_type: 'query',
      data: [{ rows_seen: '2549' }],
      read_cut: { epoch: '100', checkpoint_id: '100', taken_at_ms: '1796251161780' },
    });
    render(<WorksheetTab />);
    await screen.findByLabelText('Target');
    fireEvent.change(screen.getByLabelText('Statement'), { target: { value: 'SELECT * FROM tick_totals' } });
    expect(screen.getByRole('option', { name: /Latest.*refused on a cluster node/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Read level'), { target: { value: 'recent' } });
    fireEvent.change(screen.getByLabelText(/Minimum epoch/), { target: { value: '18446744073709551615' } });
    fireEvent.click(screen.getByRole('button', { name: /Execute statement/ }));

    await waitFor(() => expect(screen.getByText(/Committed read at epoch 100 · checkpoint 100/)).toBeInTheDocument());
    expect(api.executeSql).toHaveBeenCalledWith('SELECT * FROM tick_totals', { read_level: 'recent', min_epoch: '18446744073709551615' });
  });

  it('describes a multi-statement cluster script as one atomic migration', async () => {
    vi.mocked(api.executeSql).mockResolvedValueOnce({
      result_type: 'TOPOLOGY MIGRATION',
      object_name: 'hot, hot_out',
      topology_operation: {
        operation_id: '6f1c2c1e-6c2a-4e55-9d9f-0f1d3a2b4c5d', plan: { sha256: 'aa', encoded_len: '1' },
        admitted_sequence: '1', status_sequence: '1', state: { phase: 'planned' },
      } as never,
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline in test')));
    render(<WorksheetTab />);
    await screen.findByLabelText('Target');
    fireEvent.change(screen.getByLabelText('Statement'), {
      target: { value: "CREATE STREAM hot AS SELECT 'a;b' AS v FROM t;\nCREATE SINK hot_out FROM hot INTO KAFKA ('topic' = 'x');" },
    });
    fireEvent.click(screen.getByRole('button', { name: /Execute statement/ }));
    await waitFor(() => expect(screen.getByText(/TOPOLOGY MIGRATION hot, hot_out admitted as one atomic topology migration of 2 statements/)).toBeInTheDocument());
  });
});
