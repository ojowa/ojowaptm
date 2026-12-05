import { Logger } from '../Logger';

describe('Logger', () => {
  it('prefixes info messages consistently', () => {
    const spy = jest.spyOn(console, 'info').mockImplementation(() => undefined);

    Logger.info('connection established', { host: '192.168.1.10', port: 4455 });

    expect(spy).toHaveBeenCalledWith(
      '[ojowaPTM]',
      'connection established',
      { host: '192.168.1.10', port: 4455 }
    );
    spy.mockRestore();
  });

  it('prefixes error messages consistently', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    Logger.error('capture failed', new Error('permission denied'));

    expect(spy).toHaveBeenCalledWith(
      '[ojowaPTM]',
      'capture failed',
      expect.any(Error)
    );
    spy.mockRestore();
  });
});
