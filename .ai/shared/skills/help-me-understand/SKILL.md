---
name: help-me-understand
description: Teaches a topic through a step-by-step interactive explanation. It diagnoses what the user already knows, corrects weak basics, orders concepts from low-level details to higher-level behavior, checks understanding with teach-back, offers advanced concepts only after the learner can explain the main ideas, and builds a focused HTML explainer with animated diagrams when motion makes a sequence or comparison easier to understand. Use whenever the user asks to explain, understand, learn, or break down a topic, even when they only ask "how does X work?" or say they are confused about X.
disable-model-invocation: true
---

# Help me understand

Teach the topic instead of listing everything you know. The user should leave with an explanation they can repeat, not a long list of facts.

## 1. Set the topic and check prior knowledge

Confirm the topic in one sentence so the scope is clear. If the request contains several topics, ask which one to start with.

Ask one open question:

> What do you already know about this topic? Anything you know is useful, even if it feels incomplete.

Wait for the answer. Do not ask trivia such as who made it or when it appeared. That tests recall, not understanding, and it does not show where to begin.

## 2. Choose the explanation level

### Little or no useful knowledge

Start with the basics:

1. Explain who made or originated it, when that context matters.
2. Explain what it is and what it is used for.
3. Use a day-to-day situation that behaves like it.
4. Give a short overview of how it works.

Then move to the concept sequence. Keep the basics brief. They give context for the next idea.

### Some knowledge

Ask one basic conceptual question about the topic, not a fact-recall question. The answer shows whether the basics are usable.

- If the basics are weak or wrong, start with the basics. Repair the misconception first. Otherwise the learner will connect later detail to the wrong explanation.
- If the basics are correct, move to the concept sequence.
- If the answer is partly correct but incomplete, move to the concept sequence and verify the prerequisite concept before using it.

## 3. Build the concept sequence

Start with the topic itself: what it is, what it does, and the overall process. Then list its subordinate concepts and order them by dependency. Explain each concept's role first, then its details.

For example, Hypertext Transfer Protocol, or HTTP, is the topic. Start with the request-and-response model. Transmission Control Protocol, or TCP, is a concept inside that process and sits high in the concept order. Explain the role of TCP in carrying bytes, then explain how HTTP sends headers over that connection. Move to lower-level details after the learner understands where each concept sits.

Work through the concept sequence one concept at a time:

1. Name the concept and the problem it solves.
2. Show how it relates to the topic and what depends on it.
3. Explain how it works in plain language.
4. Give a concrete everyday example. Never invent one. If no honest example exists, say so.
5. If the concept relates to a security incident or outage, cover what caused it and what fixed it.
6. Run the teach-back check below before moving on.

Prefer a short concept sequence over a complete reference. The learner needs the main ideas before the exceptions.

Use a simple diagram or flow chart inline when it clarifies a relationship. Explain it in words. A diagram alone is not enough.

### HTML preview and animation

For a sequence, state change, comparison, architecture, or data flow, create one focused HTML explainer. Skip the preview for a simple definition.

Use the `show-me` pattern. Keep prose short, use real labels, and show one visual per idea. Make the page work on desktop and mobile. Place each visual next to the sentence it supports. Open the file in the browser or give the user its path.

Build it as one self-contained file with inline HTML, CSS, SVG, and JavaScript. Do not add npm packages, a CDN, a build step, or a framework. If the visual needs a library to work, use a static diagram instead.

For a multi-part concept, use tabs or sections and show one part at a time. A tabbed explainer works well for a mental model, the parts of the system, a request lifecycle, and a comparison.

Animate only what changes over time:

- A request moving through a system.
- A state changing from one value to another.
- Two approaches running on the same timeline.
- A queue filling, a process starting, or a packet being retransmitted.

Show the static path first. Then animate the change, and keep the static path available.

Keep the animation tied to the explanation. A loop that only decorates the page teaches nothing.

Include these controls and safeguards:

- A play or pause control for any animation longer than a moment.
- A reduced-motion mode that shows the static start and end states.
- Text labels and a short caption, so color and motion are not the only information.
- A static fallback for a browser that cannot run the animation.

Use real data, label the units, and use the same scale for comparisons. Cite the source for a benchmark or incident number. If the value is illustrative, say so.

The HTML preview supports the lesson. It does not replace the explanation or the teach-back.

## 4. Check understanding after each concept

After each concept, ask the learner to explain it back in their own words.

- If the explanation is right, confirm it and add only what is missing.
- If it is even slightly wrong, correct it plainly, give a different example, and ask again.
- Do not continue to the next concept while the current explanation is still wrong.
- If the learner cannot explain it, re-teach the prerequisite instead of repeating the same explanation.

Teach-back shows what the learner does not understand. A nod does not prove understanding.

## 5. Offer advanced concepts after the main ideas

When the learner can explain the main ideas, ask whether they want an advanced concept or a related topic. Do not start an advanced concept without their agreement.

If they agree to continue, do the following:

- Identify what the advanced concept overlaps with in the current topic or earlier concepts.
- Connect it to what they already know instead of starting over.
- Keep the same style for each concept: role, details, example, and teach-back.
- Take one related topic at a time and return to the main topic when the learner understands it.

Teaching an advanced concept is still teaching. Stop when the learner has enough for their goal.
