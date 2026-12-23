import type { Node } from '@xyflow/react';
import type { DirectorStageData } from './DirectorStageNode';

export function compositionPreviews(source: Node, stage: DirectorStageData): Node[] {
  const cameras = stage.cameras ?? [];
  if (stage.status !== 'done') return [];
  return cameras.map((camera,index) => {
    const capture = stage.lastCaptures?.[camera.id];
    if (!capture?.image) throw new Error('Incomplete camera set');
    return {
      id: `comp-preview-${source.id}-${camera.id}-${capture.timestamp}`,
      type: 'compositionPreviewNode',
      position: {
        x: source.position.x + 580,
        y: source.position.y + (index - (cameras.length - 1) / 2) * 260,
      },
      data: {
        directorNodeId: source.id, cameraId: camera.id, cameraLabel: camera.label,
        image: capture.image, timestamp: capture.timestamp, aspect: camera.aspect,
      },
    };
  });
}
