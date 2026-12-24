import { useCallback, useEffect, useRef, useState } from "react";
import type { TrafficEvent } from "../lib/types";

export interface TrafficTotals {
  direct: number;
  gateway: number;
}

export function useTrafficMeter() {
  const [traffic, setTraffic] = useState<TrafficTotals>({ direct: 0, gateway: 0 });
  const pending = useRef<TrafficTotals>({ direct: 0, gateway: 0 });
  const timer = useRef<number | null>(null);

  const flush = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const delta = pending.current;
    pending.current = { direct: 0, gateway: 0 };
    if (!delta.direct && !delta.gateway) return;
    setTraffic((current) => ({
      direct: current.direct + delta.direct,
      gateway: current.gateway + delta.gateway
    }));
  }, []);

  const record = useCallback(
    (event: TrafficEvent) => {
      pending.current[event.route] += event.bytes;
      if (timer.current === null) {
        timer.current = window.setTimeout(flush, 140);
      }
    },
    [flush]
  );

  const reset = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    pending.current = { direct: 0, gateway: 0 };
    setTraffic({ direct: 0, gateway: 0 });
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    []
  );

  return { traffic, record, reset, flush };
}
