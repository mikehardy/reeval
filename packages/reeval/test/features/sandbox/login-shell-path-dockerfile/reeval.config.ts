import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// Docker only: login shells read the image's /etc/profile. The Dockerfile layers on reeval's own
// image and puts /opt/reeval-fixture/bin on PATH. As the agent, a login shell looks the tool up:
// `sh -lc` as Cursor runs one, `bash -lc` as others do.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({
    script: [
      [
        {
          exec: "sh -lc 'command -v reeval-fixture-tool'; bash -lc 'command -v reeval-fixture-tool'",
        },
      ],
    ],
  }),
})
