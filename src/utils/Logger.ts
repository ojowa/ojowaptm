type LogArguments = unknown[];

function format(message: unknown, args: LogArguments): unknown[] {
  const prefix = '[ojowaPTM]';
  if (args.length === 0) return [prefix, message];
  return [prefix, message, ...args];
}

export const Logger = {
  debug(message: unknown, ...args: LogArguments): void {
    if (__DEV__) console.debug(...format(message, args));
  },

  info(message: unknown, ...args: LogArguments): void {
    console.info(...format(message, args));
  },

  warn(message: unknown, ...args: LogArguments): void {
    console.warn(...format(message, args));
  },

  error(message: unknown, ...args: LogArguments): void {
    console.error(...format(message, args));
  },
};
