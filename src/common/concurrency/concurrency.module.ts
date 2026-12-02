import { Global, Module } from "@nestjs/common";
import { AccountContentionGate } from "./account-contention.gate";
import { TrafficLoadService } from "./traffic-load.service";

@Global()
@Module({
  providers: [TrafficLoadService, AccountContentionGate],
  exports: [TrafficLoadService, AccountContentionGate],
})
export class ConcurrencyModule {}
