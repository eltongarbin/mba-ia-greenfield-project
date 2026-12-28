import { QueryFailedError } from 'typeorm';
import type { DataSource, EntityManager } from 'typeorm';
import { ChannelsService } from './channels.service';
import { Channel } from './entities/channel.entity';

type ManagerMock = {
  findOne: jest.MockedFunction<
    (
      entity: typeof Channel,
      options: { where: { nickname: string } },
    ) => Promise<Channel | null>
  >;
  create: jest.MockedFunction<
    (entity: typeof Channel, partial: Partial<Channel>) => Channel
  >;
  save: jest.MockedFunction<(entity: Channel) => Promise<Channel>>;
};

function makeManager(overrides: Partial<ManagerMock> = {}): ManagerMock {
  return {
    findOne: jest.fn() as ManagerMock['findOne'],
    create: jest.fn() as ManagerMock['create'],
    save: jest.fn() as ManagerMock['save'],
    ...overrides,
  };
}

function makeChannel(nickname: string): Channel {
  const channel = new Channel();
  channel.id = 'uuid';
  channel.nickname = nickname;
  channel.name = nickname;
  channel.user_id = 'user-id';
  channel.description = null;
  channel.created_at = new Date();
  channel.updated_at = new Date();
  return channel;
}

function makeUniqueError(): QueryFailedError {
  const driverError = Object.assign(new Error('duplicate nickname'), {
    code: '23505',
    detail: 'Key (nickname)=(abc) already exists.',
  });
  return new QueryFailedError('INSERT', [], driverError);
}

function makeDataSource(manager: ManagerMock): DataSource {
  const transaction = jest.fn(
    async (callback: (manager: EntityManager) => Promise<Channel>) =>
      callback(manager as unknown as EntityManager),
  );
  return { transaction } as unknown as DataSource;
}

describe('ChannelsService', () => {
  describe('createChannel', () => {
    it('derives nickname from email prefix and saves when no collision', async () => {
      const channel = makeChannel('test');
      const manager = makeManager({
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockReturnValue(channel),
        save: jest.fn().mockResolvedValue(channel),
      });
      const service = new ChannelsService(makeDataSource(manager));

      const result = await service.createChannel('user-id', 'test@example.com');

      expect(manager.findOne.mock.calls[0]).toEqual([
        Channel,
        { where: { nickname: 'test' } },
      ]);
      expect(manager.save.mock.calls).toHaveLength(1);
      expect(result.nickname).toBe('test');
    });

    it('retries with suffix when pre-check finds existing nickname', async () => {
      const colliding = makeChannel('john');
      const resolved = makeChannel('john_abc');
      const manager = makeManager({
        findOne: jest
          .fn()
          .mockResolvedValueOnce(colliding)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockReturnValue(resolved),
        save: jest.fn().mockResolvedValue(resolved),
      });
      const service = new ChannelsService(makeDataSource(manager));

      const result = await service.createChannel('user-id', 'john@example.com');

      expect(manager.findOne.mock.calls).toHaveLength(2);
      expect(manager.save.mock.calls).toHaveLength(1);
      expect(result.nickname).toMatch(/^john_[a-z0-9]{3}$/);
    });

    it('retries with suffix on concurrent unique constraint violation', async () => {
      const resolved = makeChannel('alice_abc');
      const manager = makeManager({
        findOne: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
        create: jest.fn().mockReturnValue(resolved),
        save: jest
          .fn()
          .mockRejectedValueOnce(makeUniqueError())
          .mockResolvedValueOnce(resolved),
      });
      const service = new ChannelsService(makeDataSource(manager));

      const result = await service.createChannel(
        'user-id',
        'alice@example.com',
      );

      expect(manager.save.mock.calls).toHaveLength(2);
      expect(result.nickname).toMatch(/^alice/);
    });

    it('throws after exhausting max retries', async () => {
      const existing = makeChannel('bob');
      const manager = makeManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });
      const service = new ChannelsService(makeDataSource(manager));

      await expect(
        service.createChannel('user-id', 'bob@example.com'),
      ).rejects.toThrow(
        'Nickname conflict could not be resolved after max retries',
      );
    });

    it('re-throws non-unique-constraint errors immediately', async () => {
      const unexpectedError = new Error('Connection lost');
      const channel = makeChannel('carol');
      const manager = makeManager({
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockReturnValue(channel),
        save: jest.fn().mockRejectedValue(unexpectedError),
      });
      const service = new ChannelsService(makeDataSource(manager));

      await expect(
        service.createChannel('user-id', 'carol@example.com'),
      ).rejects.toThrow('Connection lost');
      expect(manager.save.mock.calls).toHaveLength(1);
    });
  });
});
