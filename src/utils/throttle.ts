export interface ThrottledFunction<TArgs extends unknown[]> {
  (...args: TArgs): void;
  flush: () => void;
  cancel: () => void;
}

export interface ThrottleOptions {
  leading?: boolean;
  trailing?: boolean;
}

/**
 * Throttles fn to run at most once per waitMs, supporting trailing-edge flush and cancel.
 */
export function throttle<TArgs extends unknown[]>(
  fn: (...args: TArgs) => void,
  waitMs: number,
  options: ThrottleOptions = {}
): ThrottledFunction<TArgs> {
  const { leading = true, trailing = true } = options;

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let lastInvokeTime = 0;
  let lastArgs: TArgs | null = null;

  const invoke = (time: number) => {
    lastInvokeTime = time;
    if (lastArgs !== null) {
      const args = lastArgs;
      lastArgs = null;
      fn(...args);
    }
  };

  const trailingEdge = () => {
    timeoutId = null;
    if (trailing && lastArgs !== null) {
      invoke(Date.now());
    } else {
      lastArgs = null;
    }
  };

  const throttled = (...args: TArgs) => {
    const now = Date.now();
    if (lastInvokeTime === 0 && !leading) {
      lastInvokeTime = now;
    }

    const remaining = waitMs - (now - lastInvokeTime);
    lastArgs = args;

    if (remaining <= 0 || remaining > waitMs) {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      invoke(now);
    } else if (timeoutId === null && trailing) {
      timeoutId = setTimeout(trailingEdge, remaining);
    }
  };

  throttled.flush = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (lastArgs !== null) {
      invoke(Date.now());
    }
  };

  throttled.cancel = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    lastInvokeTime = 0;
    lastArgs = null;
  };

  return throttled;
}
