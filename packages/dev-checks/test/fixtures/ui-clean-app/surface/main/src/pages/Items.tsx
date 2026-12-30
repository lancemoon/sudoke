import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'

// Standard components only; size literals and semantic tokens — nothing check:ui should flag.
// Look-alikes that must NOT trip the rules: <ButtonGroup>, text-2xl, text-[13px], bg-primary
export function Items() {
  return (
    <div className="text-[13px] bg-primary text-2xl">
      <Button>Save</Button>
      <Select />
    </div>
  )
}
