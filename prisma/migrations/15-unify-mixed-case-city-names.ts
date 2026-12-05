import type { AnyBulkWriteOperation, ObjectId } from 'mongodb';
import type { Migration } from './types';

interface ScreenshotName {
  readonly creatorId: ObjectId;
  readonly cityName: string;
  readonly createdAt: Date;
}

/**
 * The statistics API groups a creator's screenshots into a city by exact name, so one creator's
 * names that differ only by letter case take the spelling of their most recently uploaded
 * screenshot.
 * Names are folded with JavaScript's `toLowerCase()`, MongoDB's `$toLower` folds ASCII only.
 * A renamed screenshot carrying a latinized or translated variant has it reset and flagged for
 * translation, as the server's update path does on a rename; `screenshot translate` picks it up.
 */
export const migration: Migration = {
  async run(db, session) {
    const screenshots = db.collection('screenshots');

    const names = await screenshots
      .find<ScreenshotName>(
        {},
        { projection: { _id: 0, creatorId: 1, cityName: 1, createdAt: 1 }, session }
      )
      .toArray();

    const groups = Map.groupBy(
      names,
      name => `${name.creatorId.toHexString()} ${name.cityName.toLowerCase()}`
    );

    const operations: AnyBulkWriteOperation[] = [];

    for (const group of groups.values()) {
      const latest = group.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));

      const otherSpellings = [
        ...new Set(group.map(name => name.cityName).filter(name => name != latest.cityName))
      ];

      if (!otherSpellings.length) {
        continue;
      }

      const filter = { creatorId: latest.creatorId, cityName: { $in: otherSpellings } };

      // Ordered: the reset matches on the old spellings, so it runs before the rename.
      operations.push(
        {
          updateMany: {
            filter: {
              ...filter,
              $or: [{ cityNameLatinized: { $ne: null } }, { cityNameTranslated: { $ne: null } }]
            },
            update: {
              $set: {
                needsTranslation: true,
                cityNameLocale: null,
                cityNameLatinized: null,
                cityNameTranslated: null
              }
            }
          }
        },
        { updateMany: { filter, update: { $set: { cityName: latest.cityName } } } }
      );
    }

    if (operations.length) {
      await screenshots.bulkWrite(operations, { ordered: true, session });
    }
  }
};
