import { IsObject, IsOptional, IsString, MaxLength } from "class-validator";

export class DocumentScopeDto {
 @IsString()
 @MaxLength(128)
 accountId!: string;

 @IsString()
 @MaxLength(128)
 membershipId!: string;
}
export class DocumentReadDto extends DocumentScopeDto {
 @IsObject()
 group!: Record<string,unknown>;

 @IsOptional()
 @IsString()
 @MaxLength(128)
 afterId?: string;

 @IsOptional()
 @IsObject()
 knownVersions?: Record<string,unknown>;
}
export class DocumentWriteDto extends DocumentScopeDto {
 @IsObject()
 command!: Record<string,unknown>;
}
