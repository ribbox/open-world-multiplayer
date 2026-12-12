/** NPC / civilian GLB paths and which kinds load before first paint. */

export const NPC_FILES = {
    boar: '/models/wild_pigboar_meshy.glb',
    wolf: '/models/low_poly_wolf.glb',
    spider: '/models/low-poly_spider.glb',
    ogre: '/models/ogre.glb',
    'ogre-caster': '/models/ogre-caster.glb',
    bandit: '/models/bandit.glb',
    wisp: '/models/wisp.glb',
    knight: '/models/knight.glb',
    cultist: '/models/cultist.glb',
    shop: '/models/merchant.glb',
    inn: '/models/innkeeper.glb',
    bank: '/models/banker.glb',
    quest: '/models/questgiver.glb',
    trainer: '/models/trainer.glb',
    broker: '/models/broker.glb'
};

export const NPC_MODEL_KINDS = Object.keys(NPC_FILES);

/** Camp folk + starter boars and bandits; everything else loads on demand. */
export const NPC_EAGER_KINDS = ['boar', 'bandit', 'shop', 'inn', 'bank', 'trainer', 'broker', 'quest'];

export const CREATURE_HEIGHT = {
    boar: 0.9,
    wolf: 1.05,
    spider: 0.62,
    wisp: 1.45,
    bandit: 1.7,
    ogre: 2.2,
    'ogre-caster': 2.05,
    knight: 1.85,
    cultist: 1.75,
    shop: 1.7,
    inn: 1.7,
    bank: 1.72,
    trainer: 1.7,
    broker: 1.68,
    quest: 1.7
};
