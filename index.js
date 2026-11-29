require("dotenv").config();

const express = require("express");
const cors = require("cors");
const authRoutes = require("./routes/auth");
const requireAuth = require("./middleware/auth");

const app = express();

app.use(cors());
app.use(express.json());
app.use("/api/auth", authRoutes);

const AIRTABLE_API_ROOT = "https://api.airtable.com/v0";
const CHILDREN_TABLE = "Children";
const COLLECTIONS_TABLE = "Collections";
const FRIENDS_TABLE = "Friends";

class AirtableRequestError extends Error {
  constructor(status, details) {
    super("Airtable request failed");
    this.status = status;
    this.details = details;
  }
}

async function fetchAllAirtableRecords(table) {
  const records = [];
  let offset;

  do {
    const url = new URL(
      `${AIRTABLE_API_ROOT}/${process.env.AIRTABLE_BASE_ID}/${encodeURIComponent(table)}`
    );

    if (offset) {
      url.searchParams.set("offset", offset);
    }

    const airtableResponse = await fetch(url, {
      headers: {
        Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`,
      },
    });

    if (!airtableResponse.ok) {
      const details = await airtableResponse.text();
      throw new AirtableRequestError(
        airtableResponse.status,
        details
      );
    }

    const data = await airtableResponse.json();

    records.push(...data.records);
    offset = data.offset;
  } while (offset);

  return records;
}

function sendServerError(res, error) {
  if (error instanceof AirtableRequestError) {
    return res.status(error.status).json({
      message: error.message,
      error: error.details,
    });
  }

  return res.status(500).json({
    message: "Server error",
    error: error.message,
  });
}

function serializeChild(record) {
  return {
    id: record.id,
    childId: record.fields["Child ID"] ?? "",
    name: record.fields.Name ?? "",
    avatar: record.fields.Avatar?.[0] ?? null,
    status: record.fields.Status ?? "",
  };
}

app.get("/", (req, res) => {
  res.send("Book Bugs server is running");
});

app.get("/api/inventory", async (req, res) => {
  try {
    const records = await fetchAllAirtableRecords(
      process.env.AIRTABLE_TABLE_ID
    );

    res.json(records);
  } catch (error) {
    sendServerError(res, error);
  }
});

const photoUploads = new Set();

app.post(
  "/api/inventory/:recordId/photo",
  requireAuth,
  express.raw({ type: "image/jpeg", limit: "4mb" }),
  async (req, res) => {
    const { recordId } = req.params;
    const photo = req.body;
    if (!/^rec[a-zA-Z0-9]{14}$/.test(recordId)) {
      return res.status(400).json({ message: "Invalid card ID." });
    }
    if (!Buffer.isBuffer(photo) || photo.length < 5 ||
        photo[0] !== 0xff || photo[1] !== 0xd8 || photo[2] !== 0xff ||
        photo.readUInt16BE(photo.length - 2) !== 0xffd9) {
      return res.status(415).json({ message: "Choose a JPEG photo." });
    }
    if (photoUploads.has(recordId)) {
      return res.status(409).json({ message: "A photo is already uploading for this card." });
    }

    photoUploads.add(recordId);
    try {
      const children = await fetchAllAirtableRecords(CHILDREN_TABLE);
      const activeChild = children.some(({ fields }) =>
        fields["Child ID"] === req.user.childId && fields.Status === "Active"
      );
      if (!activeChild) {
        return res.status(403).json({ message: "An active account is required." });
      }

      const baseId = process.env.AIRTABLE_BASE_ID;
      const table = encodeURIComponent(process.env.AIRTABLE_TABLE_ID);
      const headers = { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` };
      const recordResponse = await fetch(
        `${AIRTABLE_API_ROOT}/${baseId}/${table}/${recordId}`,
        { headers, signal: AbortSignal.timeout(15000) }
      );
      if (recordResponse.status === 404) {
        return res.status(404).json({ message: "Card not found." });
      }
      if (!recordResponse.ok) throw new Error("Card lookup failed");

      const { fields } = await recordResponse.json();
      if (fields.Type !== "Card") {
        return res.status(404).json({ message: "Card not found." });
      }
      if (fields.Attachment?.length) {
        return res.json({ attachments: fields.Attachment });
      }

      const attachmentField = "fldjajNLDCubkvSfD";
      const uploadResponse = await fetch(
        `https://content.airtable.com/v0/${baseId}/${recordId}/${attachmentField}/uploadAttachment`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            contentType: "image/jpeg",
            file: photo.toString("base64"),
            filename: `book-bug-${recordId}.jpg`,
          }),
          signal: AbortSignal.timeout(25000),
        }
      );
      if (!uploadResponse.ok) {
        console.error("Airtable card photo upload failed", uploadResponse.status);
        throw new Error("Upload failed");
      }

      const result = await uploadResponse.json();
      const attachments = result.fields?.[attachmentField];
      if (!attachments?.[0]?.url) throw new Error("Missing attachment");
      return res.json({ attachments });
    } catch {
      return res.status(502).json({ message: "Could not save the photo. Please try again." });
    } finally {
      photoUploads.delete(recordId);
    }
  }
);

app.get("/api/children", async (req, res) => {
  try {
    const records =
      await fetchAllAirtableRecords(CHILDREN_TABLE);

    const children = records
      .filter(
        (record) => record.fields.Status === "Active"
      )
      .map(serializeChild)
      .sort((a, b) =>
        a.name.localeCompare(b.name)
      );

    res.json(children);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get(
  "/api/children/search/:childId",
  requireAuth,
  async (req, res) => {
  try {
    const requestedChildId = req.params.childId
      .trim()
      .toLowerCase();

    const children =
      await fetchAllAirtableRecords(CHILDREN_TABLE);

    const childRecord = children.find(
      (record) =>
        String(record.fields["Child ID"] ?? "")
          .trim()
          .toLowerCase() === requestedChildId &&
        record.fields.Status === "Active"
    );

    if (!childRecord) {
      return res.status(404).json({
        message: "Active child not found",
      });
    }

    res.json(serializeChild(childRecord));
  } catch (error) {
    sendServerError(res, error);
  }
 }
);

app.post(
  "/api/friend-requests",
  requireAuth,
  async (req, res) => {
    try {
      const fromChildId = String(req.user.childId)
        .trim()
        .toLowerCase();

      const toChildId = String(req.body.toChildId ?? "")
        .trim()
        .toLowerCase();

      if (!toChildId) {
        return res.status(400).json({
          message: "toChildId is required",
        });
      }

      if (fromChildId === toChildId) {
        return res.status(400).json({
          message: "You cannot add yourself as a friend",
        });
      }

      const children =
        await fetchAllAirtableRecords(CHILDREN_TABLE);

      const fromChild = children.find(
        (record) =>
          String(record.fields["Child ID"] ?? "")
            .trim()
            .toLowerCase() === fromChildId &&
          record.fields.Status === "Active"
      );

      const toChild = children.find(
        (record) =>
          String(record.fields["Child ID"] ?? "")
            .trim()
            .toLowerCase() === toChildId &&
          record.fields.Status === "Active"
      );

      if (!fromChild || !toChild) {
        return res.status(404).json({
          message: "Active child not found",
        });
      }

      const existingFriendships =
        await fetchAllAirtableRecords(FRIENDS_TABLE);

      const existing = existingFriendships.find((record) => {
        const child1 = record.fields["Child 1"]?.[0];
        const child2 = record.fields["Child 2"]?.[0];

        const samePair =
          (child1 === fromChild.id && child2 === toChild.id) ||
          (child1 === toChild.id && child2 === fromChild.id);

        return (
          samePair &&
          ["Pending", "Accepted"].includes(
            record.fields.Status
          )
        );
      });

      if (existing) {
        return res.status(409).json({
          message: "Friend request or friendship already exists",
        });
      }

      const airtableResponse = await fetch(
        `${AIRTABLE_API_ROOT}/${process.env.AIRTABLE_BASE_ID}/${encodeURIComponent(FRIENDS_TABLE)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            records: [
              {
                fields: {
                  Friendship: `${fromChild.fields["Child ID"]} - ${toChild.fields["Child ID"]}`,
                  "Child 1": [fromChild.id],
                  "Child 2": [toChild.id],
                  "Requested By": [fromChild.id],
                  Status: "Pending",
                  Created: new Date().toISOString(),
                },
              },
            ],
          }),
        }
      );

      if (!airtableResponse.ok) {
        const details = await airtableResponse.text();

        throw new AirtableRequestError(
          airtableResponse.status,
          details
        );
      }

      const data = await airtableResponse.json();

      res.status(201).json({
        message: "Friend request sent",
        request: data.records[0],
      });
    } catch (error) {
      sendServerError(res, error);
    }
  }
);

app.patch(
  "/api/friend-requests/respond",
  requireAuth,
  async (req, res) => {
    try {
      const fromChildId = String(req.body.fromChildId ?? "")
        .trim()
        .toLowerCase();

      const toChildId = String(req.user.childId)
        .trim()
        .toLowerCase();

      const action = String(req.body.action ?? "")
        .trim()
        .toLowerCase();

      if (!fromChildId || !action) {
        return res.status(400).json({
          message: "fromChildId and action are required",
        });
      }

      if (!["accept", "decline"].includes(action)) {
        return res.status(400).json({
          message: "Action must be accept or decline",
        });
      }

      const children =
        await fetchAllAirtableRecords(CHILDREN_TABLE);

      const fromChild = children.find(
        (record) =>
          String(record.fields["Child ID"] ?? "")
            .trim()
            .toLowerCase() === fromChildId &&
          record.fields.Status === "Active"
      );

      const toChild = children.find(
        (record) =>
          String(record.fields["Child ID"] ?? "")
            .trim()
            .toLowerCase() === toChildId &&
          record.fields.Status === "Active"
      );

      if (!fromChild || !toChild) {
        return res.status(404).json({
          message: "Active child not found",
        });
      }

      const friendships =
        await fetchAllAirtableRecords(FRIENDS_TABLE);

      const requestRecord = friendships.find((record) => {
        const child1 = record.fields["Child 1"]?.[0];
        const child2 = record.fields["Child 2"]?.[0];
        const requestedBy = record.fields["Requested By"]?.[0];

        return (
          record.fields.Status === "Pending" &&
          child1 === fromChild.id &&
          child2 === toChild.id &&
          requestedBy === fromChild.id
        );
      });

      if (!requestRecord) {
        return res.status(404).json({
          message: "Pending friend request not found",
        });
      }

      const newStatus =
        action === "accept" ? "Accepted" : "Declined";

      const airtableResponse = await fetch(
        `${AIRTABLE_API_ROOT}/${process.env.AIRTABLE_BASE_ID}/${encodeURIComponent(FRIENDS_TABLE)}/${requestRecord.id}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            fields: {
              Status: newStatus,
            },
          }),
        }
      );

      if (!airtableResponse.ok) {
        const details = await airtableResponse.text();

        throw new AirtableRequestError(
          airtableResponse.status,
          details
        );
      }

      res.json({
        message:
          action === "accept"
            ? "Friend request accepted"
            : "Friend request declined",
        status: newStatus,
        fromChildId: fromChild.fields["Child ID"],
        toChildId: toChild.fields["Child ID"],
      });
    } catch (error) {
      sendServerError(res, error);
    }
  }
);

app.get(
  "/api/friends/:childId",
  requireAuth,
  async (req, res) => {
    try {
      const requestedChildId = req.params.childId
        .trim()
        .toLowerCase();

      const loggedInChildId = String(req.user.childId)
        .trim()
        .toLowerCase();

      if (requestedChildId !== loggedInChildId) {
        return res.status(403).json({
          message: "You can only retrieve your own friends",
        });
      }

      const children =
        await fetchAllAirtableRecords(CHILDREN_TABLE);

      const childRecord = children.find(
        (record) =>
          String(record.fields["Child ID"] ?? "")
            .trim()
            .toLowerCase() === requestedChildId &&
          record.fields.Status === "Active"
      );

      if (!childRecord) {
        return res.status(404).json({
          message: "Active child not found",
        });
      }

      const friendships =
        await fetchAllAirtableRecords(FRIENDS_TABLE);

      const acceptedFriendships = friendships.filter(
        (record) =>
          record.fields.Status === "Accepted" &&
          (
            record.fields["Child 1"]?.includes(childRecord.id) ||
            record.fields["Child 2"]?.includes(childRecord.id)
          )
      );

      const friends = acceptedFriendships
        .map((record) => {
          const child1Id = record.fields["Child 1"]?.[0];
          const child2Id = record.fields["Child 2"]?.[0];

          const friendRecordId =
            child1Id === childRecord.id
              ? child2Id
              : child1Id;

          const friend = children.find(
            (child) => child.id === friendRecordId
          );

          if (!friend || friend.fields.Status !== "Active") {
            return null;
          }

          return {
            childId: friend.fields["Child ID"] ?? "",
            name: friend.fields.Name ?? "",
            avatar: friend.fields.Avatar?.[0] ?? null,
          };
        })
        .filter(Boolean)
        .sort((a, b) =>
          a.name.localeCompare(b.name)
        );

      res.json(friends);
    } catch (error) {
      sendServerError(res, error);
    }
  }
);

app.get("/api/friend-requests/:childId", requireAuth, async (req, res) => {
  try {
    const requestedChildId = req.params.childId
      .trim()
      .toLowerCase();

    const loggedInChildId = String(req.user.childId)
      .trim()
      .toLowerCase();

    if (requestedChildId !== loggedInChildId) {
      return res.status(403).json({
        message: "You can only retrieve your own friend requests",
      });
    }

    const children =
      await fetchAllAirtableRecords(CHILDREN_TABLE);

    const childRecord = children.find(
      (record) =>
        String(record.fields["Child ID"] ?? "")
          .trim()
          .toLowerCase() === requestedChildId &&
        record.fields.Status === "Active"
    );

    if (!childRecord) {
      return res.status(404).json({
        message: "Active child not found",
      });
    }

    const friendships =
      await fetchAllAirtableRecords(FRIENDS_TABLE);

    const incomingRequests = friendships
      .filter(
        (record) =>
          record.fields.Status === "Pending" &&
          record.fields["Child 2"]?.includes(childRecord.id)
      )
      .map((record) => {
        const requesterId =
          record.fields["Requested By"]?.[0];

        const requester = children.find(
          (child) => child.id === requesterId
        );

        if (!requester) {
          return null;
        }

        return {
          childId: requester.fields["Child ID"] ?? "",
          name: requester.fields.Name ?? "",
          avatar: requester.fields.Avatar?.[0] ?? null,
        };
      })
      .filter(Boolean);

    res.json(incomingRequests);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get(
  "/api/children/:childId/collection",
  requireAuth,
  async (req, res) => {
    try {
      const requestedChildId =
        req.params.childId.trim().toLowerCase();

      const children =
        await fetchAllAirtableRecords(
          CHILDREN_TABLE
        );

      const childRecord = children.find(
        (record) =>
          String(
            record.fields["Child ID"] ?? ""
          )
            .trim()
            .toLowerCase() === requestedChildId &&
          record.fields.Status === "Active"
      );

      if (!childRecord) {
        return res.status(404).json({
          message: "Active child not found",
        });
      }

      const loggedInChildId = String(req.user.childId)
        .trim()
        .toLowerCase();

      const viewingOwnCollection =
        requestedChildId === loggedInChildId;

      if (!viewingOwnCollection) {
        const loggedInChildRecord = children.find(
          (record) =>
            String(record.fields["Child ID"] ?? "")
              .trim()
              .toLowerCase() === loggedInChildId &&
            record.fields.Status === "Active"
        );

        if (!loggedInChildRecord) {
          return res.status(403).json({
            message: "Logged-in child is not active",
          });
        }

        const friendships =
          await fetchAllAirtableRecords(FRIENDS_TABLE);

        const areFriends = friendships.some((record) => {
          if (record.fields.Status !== "Accepted") {
            return false;
          }

          const child1 = record.fields["Child 1"]?.[0];
          const child2 = record.fields["Child 2"]?.[0];

          return (
            (child1 === loggedInChildRecord.id &&
              child2 === childRecord.id) ||
            (child1 === childRecord.id &&
              child2 === loggedInChildRecord.id)
          );
        });

        if (!areFriends) {
          return res.status(403).json({
            message: "You can only view your own collection or a friend's collection",
          });
        }
      }

      const collectionRecords =
        await fetchAllAirtableRecords(
          COLLECTIONS_TABLE
        );

      const childCollectionRecords =
        collectionRecords.filter((record) =>
          record.fields.Child?.includes(
            childRecord.id
          )
        );

      const collectionByBookBugId =
        new Map();

      childCollectionRecords.forEach(
        (collectionRecord) => {
          const bookBugId =
            collectionRecord.fields[
              "Book Bug"
            ]?.[0];

          if (bookBugId) {
            collectionByBookBugId.set(
              bookBugId,
              collectionRecord
            );
          }
        }
      );

      const inventoryRecords =
        await fetchAllAirtableRecords(
          process.env.AIRTABLE_TABLE_ID
        );

      const collection = inventoryRecords
        .filter((record) =>
          collectionByBookBugId.has(record.id)
        )
        .filter(
          (record) =>
            record.fields.Type === "Card"
        )
        .map((record) => {
          const collectionRecord =
            collectionByBookBugId.get(
              record.id
            );

          return {
            ...record,

            fields: {
              ...record.fields,
              Status: "Collected",
              Qty: collectionRecord.fields.Quantity ?? 1,
            },

            collection: {
              id: collectionRecord.id,

              collectedDate:
                collectionRecord.fields[
                  "Collected Date"
                ] ?? null,

              notes:
                collectionRecord.fields
                  .Notes ?? "",
            },
          };
        })
        .sort(
          (a, b) =>
            (a.fields["Card Number"] ??
              Number.MAX_SAFE_INTEGER) -
            (b.fields["Card Number"] ??
              Number.MAX_SAFE_INTEGER)
        );

      res.json({
        child: serializeChild(childRecord),
        total: collection.length,
        collection,
      });
    } catch (error) {
      sendServerError(res, error);
    }
  }
);

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(
    `Server running at http://localhost:${PORT}`
  );
});