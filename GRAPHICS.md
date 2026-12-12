# Graphics

Each graphic used by the game, and the object it stands for. The object cell is empty when the graphic is only an effect and is not tied to a thing in the world.

A `*` at the start of a graphic name means that graphic should be used by the game. Once it is, the `*` is removed and this table shows the graphic the game actually uses.

## Effects

| Graphic | Object |
| --- | --- |
| Death burst | |
| Hit flash | |
| Damage number | |
| Heal number | |
| Experience number | |
| Hurt veil | |
| Arcane Missile bolt | |
| Arcane Surge bolt | |
| Mend glow | |
| Power Strike slash | |
| Cleave slash | |

## Spells and actions

Icons are cells on `icons/fantasy-icons.png`, the transparent sheet from Shikashi's Fantasy Icons Pack. Arcane Missile repeats that lightning cell once per rank.

| Graphic | Object |
| --- | --- |
| icons/fantasy-icons.png cell 81 | Sword |
| icons/fantasy-icons.png cell 48 | Power Strike |
| icons/fantasy-icons.png cell 49 | Cleave |
| icons/fantasy-icons.png cell 104 | Staff |
| icons/fantasy-icons.png cell 8 | Arcane Missile |
| icons/fantasy-icons.png cell 336 | Arcane Surge |
| icons/fantasy-icons.png cell 53 | Mend |
| icons/fantasy-icons.png cell 70 | Gather |
| icons/fantasy-icons.png cell 160 | Bag |
| icons/fantasy-icons.png cell 117 | Character sheet |
| Quest mark | Quest giver |

## Items

| Graphic | Object |
| --- | --- |
| icons/fantasy-icons.png cell 144 | Health potion |
| icons/fantasy-icons.png cell 145 | Mana potion |
| icons/fantasy-icons.png cell 172 | Rough Bomb, Bitter Flask, Heavy Bomb |
| icons/fantasy-icons.png cell 272 | Wood |
| icons/fantasy-icons.png cell 273 | Stone |
| icons/fantasy-icons.png cell 279 | Cloth |
| icons/fantasy-icons.png cell 280 | Leather |
| icons/fantasy-icons.png cell 274 | Ore |
| icons/fantasy-icons.png cell 276 | Gem |
| icons/fantasy-icons.png cell 191 | Herb |
| icons/fantasy-icons.png cell 321 | Powder |
| icons/fantasy-icons.png cell 200 | Coins |
| icons/fantasy-icons.png cell 268 | Junk |
| icons/fantasy-icons.png cell 218 | Recipe |
| icons/fantasy-icons.png cell 219 | Quest item |
| icons/fantasy-icons.png cell 120 | Cloth armor |
| icons/fantasy-icons.png cell 118 | Leather armor |
| icons/fantasy-icons.png cell 116 | Plate armor |

## Held tools

These are drawn on the character while that tool is in use. They are not separate world objects. The grip is the handle end.

| Graphic | Object | Link |
| --- | --- | --- |
| models/simple_axe.glb | Axe | https://skfb.ly/6UuGS |
| models/pick_axe.glb | Pickaxe | https://skfb.ly/pBtsV |
| models/stylized_emerald_sword.glb | Sword | https://skfb.ly/oK9Kq |
| models/wizards_staff.glb | Staff | https://skfb.ly/6CPOA |
| Target ring | Selected target | |

## World models

State is where that graphic stands. **Done** is the model the game should keep. **In game** is wired up, but it is still someone else's mesh or a painted one. **Needs work** is wired up and not finished. **Placeholder** is the old simple shape. **Not used** is a file the game no longer loads.

| Graphic | Object | Link | State |
| --- | --- | --- | --- |
| models/player.glb | Player | | In game. Built with limbs, idle, walk, and a swing. Cloth, leather, and plate change what is shown. |
| models/npc.glb | | | Not used. |
| models/wild_pigboar_meshy.glb | Wild boar | https://skfb.ly/p9qVQ | In game. |
| models/low_poly_wolf.glb | Wolf | https://skfb.ly/698Sv | In game. Vertex colors. Faces the player. |
| models/low-poly_spider.glb | Moss spider | https://skfb.ly/6YONM | In game. Attacks from the front. |
| models/bandit.glb | Bandit | | In game. Textured and rigged with sword; hostile crimson tint applied in client. Mesh body still coarse, but presentation is playable. |
| models/ogre.glb | Hill ogre | | Done. Textured and rigged. Attacks with its arms. |
| models/ogre-caster.glb | Ogre shaman | | Done. Textured and rigged. Casts a bolt. Ogre zones spawn a mix of both. |
| models/ogre_lowpoly.glb | | https://skfb.ly/n5ifd0a | Not used. Replaced by the two ogres above. |
| models/wisp.glb | Fen wisp | | Done. A floating cloud fairy with wings and mist tails. Casts a pale bolt. |
| models/knight.glb | Plate knight | | Done. Textured and rigged. Sword and shield. Melee only. |
| models/cultist.glb | Cultist | | Done. Textured and rigged. Alternates a dagger and a violet bolt. |
| models/merchant.glb | Merchant | | Done. Textured, skinned, idle and walk. |
| models/innkeeper.glb | Innkeeper | | Done. Textured, skinned, idle and walk. |
| models/banker.glb | Banker | | Done. Textured, skinned, idle and walk. |
| models/trainer.glb | Trainer | | Done. Textured, skinned, idle and walk. |
| models/broker.glb | Market broker | | Done. Textured, skinned, idle and walk. |
| models/questgiver.glb | Quest giver | | Done. Textured, skinned, idle and walk. Replaces the cat. |
| models/camp.glb | Camp | Done | Done |
| models/inn.glb | Inn | Done | Done |
| models/cabin.glb | Cabin | Done | Done |
| models/chest.glb | Loot chest | Done | Done |
| models/terrain-grass.glb | Grass ground | Done | Done |
| models/tall-grass.glb | Plains grass | https://threejsassets.com/assets/tall-grass | Done. Replaces the flat blades. |
| models/terrain-sand.glb | Sand | Done | Done |
| models/tree.glb | Scenery tree | Done | Done |
| models/gather-tree.glb | Gatherable tree | Done | Done |
| models/rock.glb | Scenery rock | Done | Done |
| models/mine-rock.glb | Mining rock | Done | Done |
| models/heather-shrub.glb | Herb node | https://threejsassets.com/assets/heather-shrub | Done |
| models/rsa-desert-boulder.glb | Powder node | https://threejsassets.com/assets/rsa-desert-boulder | Done. Sulfur. About 50 cm across. |
| models/gravel-heap.glb | Player body | https://threejsassets.com/assets/gravel-heap | Done. The marker on a dead player's corpse. |
| Water surface | River, lake, sea | | Drawn in code. |
| Cliff tint | World-edge hills | | Drawn in code. |
| Name plate | Named character | | Drawn in code. |
| Ghost tint | Dead player | | Drawn in code. |

Removed from the repo (do not add them back): `boar.glb`, `wolf.glb`, `spider.glb`, `shop.glb`, `quest.glb`, `low-poly-person.glb`, `cat-person_untextured.glb`, `ogre_lowpoly.glb`, `npc.glb`. Live creatures use the `low_poly_*` / `wild_pigboar_meshy` / role models listed above.
