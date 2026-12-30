# Screen request form

**English** · [한국어](ui-request-guide.ko.md)

For planners who want to **specify a screen themselves**. Fill in one table in the words that appear on the screen; developers and coding agents build the
menu, the screens and their behavior from it.

1. [What belongs here](#1-what-belongs-here)
2. [How much to write](#2-how-much-to-write)
3. [The form](#3-the-form)
4. [How to fill it in](#4-how-to-fill-it-in)
5. [Example](#5-example)
6. [What becomes of it](#6-what-becomes-of-it)

## 1. What belongs here

Only **what a screen shows and how it behaves**. Ask yourself: *would this have to be the same on another screen?* If yes, it is business and goes into a
[feature request](feature-request-guide.md).

| Leave out | Because |
|---|---|
| actions and rules of the business | they belong in a [feature request](feature-request-guide.md) |
| colors, pixels, components | the standard components of the [surface guide](../../../packages/kernel/docs/surface-development-guide.md) decide. Names such as table, card, chart, select, dialog are fine |

One exception: say what a number means ("active customers = …") next to the card that shows it. It is moved to a feature request on arrival, because every screen and agent has to
show the same number.

## 2. How much to write

What you write is kept; what you leave out is up to the builder. One question decides: **if it came out wrong, would you see it on the screen?**

- **If you would, leave it rough.** Details of the layout, the choice of widgets and wording are easier to correct on the finished screen. Rebuilding a screen changes neither
  the business nor the data.
- **If you would not, be exact.** Who sees it, what screens share or do not share, what comes first, what a number means. A screen can look right and still be wrong here.

For a first screen or a new structure, make **one round with a mockup**: the builder draws it in gray from your form, you put your corrections **into the
form** as sentences, and it is drawn again. The approved picture goes along with the form. Standard admin screens need no mockup.

**The form is the only source.** A mockup illustrates it. Corrections made only in the picture get lost, so keep the approved one and throw away the
drafts.

## 3. The form

Title it "Screens of <app>". First write the **common frame**: layout, menu per role, and what appears when there is no data or a request fails. Skip it if it exists
already. Then one row per screen.

| Screen | Purpose | Contents | Rules |
|---|---|---|---|
| | why it exists, in one sentence | what is shown: cards, tables, charts, filters, buttons | how it behaves: who sees it, operation, states |

## 4. How to fill it in

- **One screen, one row.** If a row gets too long, keep a summary there and write the rest below the table. New screens are new rows, not new documents.
- **Every screen has a purpose.** For screens every app has, one line is enough: "standard login".
- **Give the reason for a position**: "filter above the table, because people narrow down first". Positions change with the screen size, the
  reason stays.
- **Rules can be checked by using the screen.** "Each screen keeps its own period" is a rule; "easy to use" is a wish.
- **Say who sees each screen.**
- **Empty and failed are rules too.** What you do not write is decided for you.
- **An empty rules field is fine.** It says that there are none.
- **A mockup is one gray, static HTML file in the repository**, one per screen. It shows the areas with a name and a line of description, no
  real data. Do not link to outside tools: such links die. Sketches and photos from planners are always welcome.

## 5. Example

The fictional bank of the [feature request examples](feature-request-guide.md#4-examples), seen from its screens.

| Screen | Purpose | Contents | Rules |
|---|---|---|---|
| Today (home) | see at a glance what to do today | choice of period (today / this week), applies to all cards below / three small cards (waiting for approval, new consultations, active customers), so that the key numbers show without scrolling / table of proposals waiting for approval, details after the summary | everyone sees it / changing the period changes every card / active customers = customers with at least one consultation or proposal in the period (→ moved to a feature request) / the period does not carry over to other screens |
| Customers | see which customers have been waiting | table (name, clerk, product, last consultation), the last consultation at the right end, so that long gaps stand out / filter by clerk above the table, because people narrow down first / 20 per page | clerks see their own customers, managers all / a click on a heading sorts |
| Employees | manage accounts and assignments | table, 20 per page / edit icon in the row → dialog (role, customers) / adding uses the same dialog | managers only / resetting a password asks for confirmation |

## 6. What becomes of it

| Field | Used for |
|---|---|
| Screen | one screen. Menu, name and address follow the [surface guide](../../../packages/kernel/docs/surface-development-guide.md) |
| Purpose | its title and help text |
| Contents | what fills it. Data comes from queries; a query that is missing becomes a feature request |
| Rules | states and behavior. "Who sees it" becomes the right to read and the menu |

**What is not under the rules is up to the builder.** Write down whatever has to hold.
