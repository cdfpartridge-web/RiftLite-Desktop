import { buildAtlasReview, type AtlasReviewInput } from "../shared/atlasReview";
self.onmessage = (message: MessageEvent<AtlasReviewInput>) => {
  self.postMessage(buildAtlasReview(message.data));
};
