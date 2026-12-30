# Why this architecture

**English** · [한국어](why-this-architecture.ko.md)

> Instead of working the way the software decided, I arrange my screens, run my processes and hand work to agents the way I want. Together with AI.

That sentence is the goal. Reuse, separate layers, controlled execution and easy maintenance are how SUDOKE gets there.

## 1. What changes is how software is used

In a typical product, people work the way the product decided: its screens, its data structures, its automation. Personalization stays
within the settings the product prepared. When it cannot express how someone works, the person adapts to the product.

SUDOKE turns this around. The person describes the work, AI builds the tool for it (a screen, an automation, an agent), and the business
system that is already there carries it out.

| | Usual way | Here |
|---|---|---|
| Screens | configure what the vendor made | build the one you want, with AI |
| Processes | the workflows the product offers | the process your goal needs |
| Automation | fixed triggers and actions | an agent judges the situation and acts |
| Extension | the extension points of the product | combine the published capabilities |
| Who adapts | the person | the software |

Many products can be customized a lot. The difference is whether that is an extra, or the normal way of using the software.

## 2. Who defines what

> Experts of a business define its rules and answer for them. Everyone else uses those capabilities through the screens and agents they
> want, without building the rules again.

| | Domain expert | User |
|---|---|---|
| Role | defines what the business can do, and its rules | arranges their own working environment from it |
| Designs | commands, data, state transitions, rights, constraints | screens, processes, agents, dashboards |
| Answers for | correctness, consistency, safety | whether it suits their own work |
| What AI does | turns the expert's request into code | turns the user's intent into tools |

**Users do not design the domain.** The rights in finance or the approvals in a project need expertise and responsibility. Users only
have to say what they want to get done.

**Experts do not have to be programmers.** They write a [request form](../agents/dev/feature-request-guide.md) with the purpose, the steps
and the rules. AI translates it into commands, transition tables and checks
([domain guide](../../packages/kernel/docs/domain-development-guide.md)). What AI wrote runs under the same gate, invariants and replay
checks as everything else, which is where a wrong translation shows.

Separating the domain pays three times:

1. **Rules stay the same while views differ.** A manager wants the risk overview, a team lead the late work, a clerk today's tasks. None of
   them needs a different rule.
2. **Freedom does not cost reliability.** It is clear what may change (screens, agents) and what may not (rules, rights, records).
3. **A new working environment needs no new domain.** The expertise is defined once and used in any number of ways.

## 3. Why now

Getting a tool that fits your work used to take requirements, design, code, integration, tests and deployment, all by developers.
Consider this request:

> Every morning, look at my projects and find the work that is likely to be late. Show it on a dashboard by importance and risk. When I
> approve, register follow-up work for the person in charge.

It combines queries, judgement, a screen, actions, approval, rights and a record. AI can now build that combination, and software becomes an
environment that is arranged as needed.

What matters is not that AI writes code. It is that the distance between what a person intends and a system that does it gets shorter.
For that, AI has to find out by itself what the system can do. This is why the domain is published as a contract.

## 4. Three levels in one structure

| Level | What a person can do | Example |
|---|---|---|
| 1. Screens | see information their way | a dashboard of one's own |
| 2. Processes | combine capabilities to do work | collect → analyze → report |
| 3. Intelligent processes | let AI read the situation, judge and act | notice a risk → suggest a response → act once approved |

Products support some of these. SUDOKE connects all three in one structure, so that a new need is met by changing one's own environment and
not by waiting for a vendor.

## 5. The three layers serve this goal

| Layer | Its question | Designed by | Guarantees |
|---|---|---|---|
| **Kernel** | How is execution controlled, and why can it be trusted? | platform designers | safety, for every app alike |
| **Domain** | What is possible in this business, and under which rules? | its experts, with AI as translator | correctness and consistency |
| **Surface** | How do I want to use it? | users and AI agents | freedom |

Surfaces can be free because the control is already in the kernel. The control does not weigh on anyone because surfaces need not know
about it.

The three layers are one way to reach the goal, not the goal. If a better structure is found, they may change; the goal stays.

The parts and rules of each layer are in the [concept](agent-first-app-concept.md#3-what-each-layer-does). What the kernel does not do is in
[scope and roadmap](roadmap.md).

## 6. Where this may lead

This is a hypothesis, not a forecast.

- **Now**: vendors define the features, people choose and configure.
- **In between**: AI operates existing products for people, still bound to what each product offers.
- **Then**: people describe a goal. AI arranges screens and processes across systems, and agents judge and act.

Not everyone wants to build their own tools, and finished products will not go away. The two will exist side by side, with more room for
those who want to shape their own.
