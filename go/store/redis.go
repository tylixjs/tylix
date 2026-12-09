package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/tylixjs/tylix/go/ordered"
)

// incrementScript is Node's: INCRBY, and set the expiry only when the key
// has none yet, atomically.
var incrementScript = redis.NewScript(`
local value = redis.call('INCRBY', KEYS[1], ARGV[1])
if tonumber(ARGV[2]) > 0 and redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return value`)

// redisStore is STORE_DRIVER=redis (createRedisStore): values as JSON
// text, expiry with PX, Node's counter script and pub/sub. The client
// connects on first use and reconnects by itself; subscriptions are
// renewed after a reconnect.
type redisStore struct {
	client *redis.Client
	hub    *hub

	mu     sync.Mutex
	pubsub *redis.PubSub
	subbed map[string]bool
}

// Redis is a store in Redis at url (redis:// or rediss://).
func Redis(url, prefix string) (*Store, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		return nil, fmt.Errorf("REDIS_URL isn't usable: %w", err)
	}
	return &Store{driver: &redisStore{client: redis.NewClient(opts), hub: newHub(), subbed: map[string]bool{}}, prefix: prefix}, nil
}

func (r *redisStore) name() string { return "redis" }

func redisFailed(err error) error { return fmt.Errorf("Redis: %w", err) }

func (r *redisStore) get(ctx context.Context, key string) (any, bool, error) {
	text, err := r.client.Get(ctx, key).Result()
	if errors.Is(err, redis.Nil) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, redisFailed(err)
	}
	v, err := ordered.Decode([]byte(text))
	if err != nil {
		return nil, false, nil
	}
	return v, true, nil
}

func (r *redisStore) set(ctx context.Context, key string, value any, ttl time.Duration) error {
	text, err := ordered.MarshalString(value)
	if err != nil {
		return err
	}
	args := []any{"SET", key, text}
	if ttl > 0 {
		args = append(args, "PX", max(ttl.Milliseconds(), 1))
	}
	if err := r.client.Do(ctx, args...).Err(); err != nil {
		return redisFailed(err)
	}
	return nil
}

func (r *redisStore) delete(ctx context.Context, key string) error {
	if err := r.client.Del(ctx, key).Err(); err != nil {
		return redisFailed(err)
	}
	return nil
}

func (r *redisStore) deletePrefix(ctx context.Context, prefix string) (int64, error) {
	var pattern strings.Builder
	for _, c := range prefix {
		if strings.ContainsRune(`*?[]\`, c) {
			pattern.WriteByte('\\')
		}
		pattern.WriteRune(c)
	}
	pattern.WriteByte('*')
	var cursor uint64
	var count int64
	for {
		keys, next, err := r.client.Scan(ctx, cursor, pattern.String(), 500).Result()
		if err != nil {
			return count, redisFailed(err)
		}
		if len(keys) > 0 {
			n, err := r.client.Del(ctx, keys...).Result()
			if err != nil {
				return count, redisFailed(err)
			}
			count += n
		}
		if next == 0 {
			return count, nil
		}
		cursor = next
	}
}

func (r *redisStore) increment(ctx context.Context, key string, by int64, ttl time.Duration) (int64, error) {
	n, err := incrementScript.Run(ctx, r.client, []string{key}, fmt.Sprint(by), fmt.Sprint(ttl.Milliseconds())).Int64()
	if err != nil {
		return by, redisFailed(err)
	}
	return n, nil
}

func (r *redisStore) publish(ctx context.Context, channel string, text []byte) error {
	if err := r.client.Publish(ctx, channel, string(text)).Err(); err != nil {
		return redisFailed(err)
	}
	return nil
}

func (r *redisStore) subscribe(ctx context.Context, channel string) (*Subscription, error) {
	sub := r.hub.add(channel)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pubsub == nil {
		// The first subscription connects, and its SUBSCRIBE is confirmed
		// before this returns: no message published after it is lost.
		ps := r.client.Subscribe(ctx, channel)
		if _, err := ps.Receive(ctx); err != nil {
			_ = ps.Close()
			sub.Close()
			return nil, redisFailed(err)
		}
		r.pubsub = ps
		r.subbed[channel] = true
		go r.listen(ps)
		return sub, nil
	}
	if !r.subbed[channel] {
		// go-redis subscribes again after a reconnect, this one included.
		if err := r.pubsub.Subscribe(ctx, channel); err != nil {
			sub.Close()
			return nil, redisFailed(err)
		}
		r.subbed[channel] = true
	}
	return sub, nil
}

func (r *redisStore) listen(ps *redis.PubSub) {
	for msg := range ps.Channel(redis.WithChannelSize(1024)) {
		r.hub.deliver(msg.Channel, []byte(msg.Payload))
	}
}
